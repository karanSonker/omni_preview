import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { LiveStreamManager, PRESETS, normalizeTransport, RtspTransport } from './liveStream';
import { installFfmpeg } from './ffmpeg';
import { detectPtz, PtzController, PtzCapability, parseCameraUrl } from './ptz';
import { ComputeReport, writeReportFiles } from './report';

/**
 * Webview panel for the Live Stream Lab: preview a camera stream, drive the
 * camera's view over ONVIF when it supports it, and show the compute cost of
 * the pipeline live — either as a continuous preview or as a timed recording,
 * with a report generated when it stops.
 */
export class LiveStreamPanel {
    public static current: LiveStreamPanel | undefined;

    private readonly panel: vscode.WebviewPanel;
    private readonly manager = new LiveStreamManager();
    private readonly disposables: vscode.Disposable[] = [];
    private readonly reportDir: string;
    private lastStart: {
        presetId: string;
        url: string;
        transport: RtspTransport;
        audio: boolean;
    } | null = null;
    private audioFallbackUsed = false;
    private ptz: { capability: PtzCapability; controller: PtzController | null } | null = null;
    private ptzHost: string | null = null;

    public static createOrShow(context: vscode.ExtensionContext): void {
        const column = vscode.window.activeTextEditor
            ? vscode.ViewColumn.Beside
            : vscode.ViewColumn.Active;
        if (LiveStreamPanel.current) {
            LiveStreamPanel.current.panel.reveal(column);
            return;
        }
        LiveStreamPanel.current = new LiveStreamPanel(context, column);
    }

    private constructor(context: vscode.ExtensionContext, column: vscode.ViewColumn) {
        const extensionUri = context.extensionUri;
        this.reportDir = path.join(context.globalStorageUri.fsPath, 'reports');
        this.panel = vscode.window.createWebviewPanel(
            'omniMedia.liveStream',
            'Live Stream Lab',
            column,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [extensionUri]
            }
        );
        this.panel.webview.html = this.buildHtml(extensionUri);

        this.manager.onMetrics = (presetId, snapshot) => {
            void this.post({ type: 'metrics', presetId, snapshot });
        };
        this.manager.onStatus = (message, isError) => {
            void this.post({ type: 'status', message, isError: !!isError });
        };

        this.panel.webview.onDidReceiveMessage(async (message) => {
            switch (message?.type) {
                case 'ready': {
                    await this.postCapabilities();
                    break;
                }
                case 'installFfmpeg': {
                    const installed = await installFfmpeg();
                    if (installed) {
                        await this.postCapabilities();
                    }
                    break;
                }
                case 'start': {
                    const preset = PRESETS.find((p) => p.id === message.presetId);
                    if (!preset) {
                        return;
                    }
                    try {
                        const url = String(message.url ?? '').trim();
                        const transport = normalizeTransport(message.transport);
                        const audio = message.audio !== false;
                        const playlistUrl = await this.manager.start(
                            preset,
                            url,
                            transport,
                            audio
                        );
                        this.lastStart = { presetId: preset.id, url, transport, audio };
                        this.audioFallbackUsed = false;
                        await this.post({ type: 'streamReady', presetId: preset.id, url: playlistUrl });
                        void this.probePtz(url);
                    } catch (err) {
                        await this.post({
                            type: 'streamError',
                            message: err instanceof Error ? err.message : String(err)
                        });
                    }
                    break;
                }
                case 'record': {
                    await this.startRecording(message);
                    break;
                }
                case 'stop': {
                    // Capturing the report before stopping keeps the samples that
                    // would otherwise be thrown away with the session.
                    const wasLive = this.manager.activeMode === 'live';
                    const report = wasLive ? this.manager.currentReport() : null;
                    await this.manager.stop();
                    await this.post({ type: 'streamStopped' });
                    if (report && report.sampleCount > 0) {
                        await this.emitReport(report);
                    }
                    break;
                }
                case 'playbackError': {
                    await this.retryWithoutAudio(String(message.detail ?? ''));
                    break;
                }
                case 'ptzMove': {
                    await this.handlePtz(
                        () =>
                            this.ptz?.controller?.move(
                                Number(message.pan) || 0,
                                Number(message.tilt) || 0,
                                Number(message.zoom) || 0
                            ) ?? Promise.resolve()
                    );
                    break;
                }
                case 'ptzStop': {
                    await this.handlePtz(
                        () => this.ptz?.controller?.stop() ?? Promise.resolve()
                    );
                    break;
                }
                case 'ptzPreset': {
                    await this.handlePtz(
                        () => this.ptz?.controller?.gotoPreset(String(message.token)) ?? Promise.resolve()
                    );
                    break;
                }
                case 'ptzProbe': {
                    await this.probePtz(String(message.url ?? '').trim(), true);
                    break;
                }
                case 'openReport': {
                    const target = String(message.path ?? '');
                    if (target) {
                        await this.openReport(target);
                    }
                    break;
                }
                case 'benchmark': {
                    const presetIds: string[] = Array.isArray(message.presetIds)
                        ? message.presetIds
                        : PRESETS.map((p) => p.id);
                    const seconds = Math.max(5, Math.min(60, Number(message.seconds) || 12));
                    const results = await this.manager.benchmark(
                        String(message.url ?? '').trim(),
                        presetIds,
                        seconds,
                        (index, total, presetId) => {
                            void this.post({ type: 'benchmarkProgress', index, total, presetId });
                        },
                        normalizeTransport(message.transport),
                        message.audio !== false
                    );
                    await this.post({ type: 'benchmarkDone', results });
                    break;
                }
                default:
                    break;
            }
        }, undefined, this.disposables);

        this.panel.onDidDispose(() => {
            void this.manager.stop();
            this.disposables.forEach((d) => d.dispose());
            LiveStreamPanel.current = undefined;
        }, undefined, this.disposables);
    }

    /**
     * Restarts the current stream without its audio track.
     *
     * VS Code's Chromium reports AAC as supported even when no audio decoder is
     * available, which makes the whole MSE pipeline fail. Retrying without audio
     * keeps the video preview working instead of failing outright.
     */
    private async retryWithoutAudio(detail: string): Promise<void> {
        const last = this.lastStart;
        if (!last || this.audioFallbackUsed || !last.audio) {
            return;
        }
        const preset = PRESETS.find((p) => p.id === last.presetId);
        if (!preset) {
            return;
        }
        this.audioFallbackUsed = true;
        try {
            const playlistUrl = await this.manager.start(preset, last.url, last.transport, false);
            await this.post({ type: 'streamReady', presetId: preset.id, url: playlistUrl });
            await this.post({
                type: 'status',
                message:
                    'Audio track dropped — this build of VS Code cannot decode the ' +
                    `camera audio${detail ? ` (${detail})` : ''}. Video preview continues.`,
                isError: false
            });
        } catch (err) {
            await this.post({
                type: 'streamError',
                message: err instanceof Error ? err.message : String(err)
            });
        }
    }

    /** Asks where to save, then captures while the compute panel keeps sampling. */
    private async startRecording(message: {
        url?: unknown;
        presetId?: unknown;
        transport?: unknown;
        audio?: unknown;
        seconds?: unknown;
    }): Promise<void> {
        const preset = PRESETS.find((p) => p.id === message.presetId);
        const url = String(message.url ?? '').trim();
        if (!preset || !url) {
            return;
        }
        const seconds = Math.max(1, Math.min(3600, Number(message.seconds) || 60));

        const target = await vscode.window.showSaveDialog({
            title: 'Save camera recording',
            saveLabel: 'Start recording',
            defaultUri: vscode.Uri.file(
                path.join(defaultCaptureDir(), `camera-${timestampSlug()}.mkv`)
            ),
            filters: { 'Matroska video': ['mkv'], 'All files': ['*'] }
        });
        if (!target) {
            await this.post({ type: 'recordCancelled' });
            return;
        }

        const transport = normalizeTransport(message.transport);
        const audio = message.audio !== false;
        this.lastStart = { presetId: preset.id, url, transport, audio };

        try {
            const report = await this.manager.record(
                preset,
                url,
                transport,
                audio,
                seconds,
                target.fsPath
            );
            await this.emitReport(report, path.dirname(target.fsPath));
        } catch (err) {
            await this.post({
                type: 'streamError',
                message: err instanceof Error ? err.message : String(err)
            });
        }
    }

    /**
     * Detects ONVIF PTZ for the camera in `url` and tells the webview whether to
     * show movement controls. Detection is best-effort: cameras without a PTZ
     * service simply get a reason instead of dead buttons.
     */
    private async probePtz(url: string, force = false): Promise<void> {
        const parsed = parseCameraUrl(url);
        if (!parsed) {
            await this.post({ type: 'ptz', supported: false, reason: 'camera URL not understood' });
            return;
        }
        if (!force && this.ptzHost === parsed.host && this.ptz) {
            await this.post({ type: 'ptz', ...this.ptz.capability });
            return;
        }
        this.ptzHost = parsed.host;
        await this.post({ type: 'ptz', probing: true });

        const capability = await detectPtz(parsed, parsed.port ? [parsed.port] : []);
        const controller = capability.supported
            ? new PtzController(capability, parsed)
            : null;
        this.ptz = { capability, controller };

        let presets: { token: string; name: string }[] = [];
        if (controller) {
            try {
                presets = await controller.presets();
            } catch {
                presets = [];
            }
        }
        await this.post({ type: 'ptz', ...capability, presets });
    }

    private async handlePtz(action: () => Promise<void>): Promise<void> {
        if (!this.ptz?.controller) {
            return;
        }
        try {
            await action();
        } catch (err) {
            await this.post({
                type: 'status',
                message: `Camera control failed: ${
                    err instanceof Error ? err.message : String(err)
                }`,
                isError: true
            });
        }
    }

    /** Writes the report, shows it in the panel, and offers to open the file. */
    private async emitReport(report: ComputeReport, directory?: string): Promise<void> {
        let markdownPath: string | null = null;
        let jsonPath: string | null = null;
        const dir = directory ?? this.reportDir;
        const base = `compute-${timestampSlug()}`;
        try {
            const written = writeReportFiles(report, dir, base);
            markdownPath = written.markdownPath;
            jsonPath = written.jsonPath;
        } catch (err) {
            await this.post({
                type: 'status',
                message: `Report could not be written: ${
                    err instanceof Error ? err.message : String(err)
                }`,
                isError: true
            });
        }

        await this.post({ type: 'report', report, markdownPath, jsonPath });

        if (markdownPath) {
            const choice = await vscode.window.showInformationMessage(
                `Compute report ready: ${path.basename(markdownPath)}`,
                'Open report',
                'Reveal folder'
            );
            if (choice === 'Open report') {
                await this.openReport(markdownPath);
            } else if (choice === 'Reveal folder') {
                await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(markdownPath));
            }
        }
    }

    private async openReport(filePath: string): Promise<void> {
        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
            await vscode.window.showTextDocument(document, { preview: true });
        } catch (err) {
            void vscode.window.showErrorMessage(
                `Could not open the report: ${err instanceof Error ? err.message : String(err)}`
            );
        }
    }

    private async postCapabilities(): Promise<void> {
        const capabilities = await LiveStreamManager.detectCapabilities();
        await this.post({
            type: 'capabilities',
            capabilities,
            presets: PRESETS.map((p) => ({
                id: p.id,
                label: p.label,
                detail: p.detail,
                backend: p.backend
            }))
        });
    }

    private async post(message: unknown): Promise<void> {
        try {
            await this.panel.webview.postMessage(message);
        } catch {
            // panel disposed
        }
    }

    private buildHtml(extensionUri: vscode.Uri): string {
        const webview = this.panel.webview;
        const htmlPath = vscode.Uri.joinPath(extensionUri, 'media', 'live.html');
        const html = fs.readFileSync(htmlPath.fsPath, 'utf8');

        const csp = [
            "default-src 'none'",
            `img-src ${webview.cspSource} data: https:`,
            `media-src ${webview.cspSource} blob: http://127.0.0.1:* https:`,
            `script-src ${webview.cspSource} https://cdn.jsdelivr.net https://unpkg.com`,
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            'worker-src blob:',
            `connect-src ${webview.cspSource} http://127.0.0.1:* https:`
        ].join('; ');

        const mainJs = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'live.js'));
        const mainCss = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'live.css'));

        return html
            .replace('${csp}', csp)
            .replace('${mainJs}', mainJs.toString())
            .replace('${mainCss}', mainCss.toString());
    }
}

/** Where a capture is offered by default: the open workspace, else home. */
function defaultCaptureDir(): string {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) {
        return folder.uri.fsPath;
    }
    return process.env.USERPROFILE ?? process.env.HOME ?? process.cwd();
}

function timestampSlug(): string {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    return (
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    );
}
