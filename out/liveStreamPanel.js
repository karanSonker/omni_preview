"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.LiveStreamPanel = void 0;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const liveStream_1 = require("./liveStream");
const ffmpeg_1 = require("./ffmpeg");
const ptz_1 = require("./ptz");
const report_1 = require("./report");
/**
 * Webview panel for the Live Stream Lab: preview a camera stream, drive the
 * camera's view over ONVIF when it supports it, and show the compute cost of
 * the pipeline live — either as a continuous preview or as a timed recording,
 * with a report generated when it stops.
 */
class LiveStreamPanel {
    static createOrShow(context) {
        const column = vscode.window.activeTextEditor
            ? vscode.ViewColumn.Beside
            : vscode.ViewColumn.Active;
        if (LiveStreamPanel.current) {
            LiveStreamPanel.current.panel.reveal(column);
            return;
        }
        LiveStreamPanel.current = new LiveStreamPanel(context, column);
    }
    constructor(context, column) {
        this.manager = new liveStream_1.LiveStreamManager();
        this.disposables = [];
        this.lastStart = null;
        this.audioFallbackUsed = false;
        this.ptz = null;
        this.ptzHost = null;
        const extensionUri = context.extensionUri;
        this.reportDir = path.join(context.globalStorageUri.fsPath, 'reports');
        this.panel = vscode.window.createWebviewPanel('omniMedia.liveStream', 'Live Stream Lab', column, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [extensionUri]
        });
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
                    const installed = await (0, ffmpeg_1.installFfmpeg)();
                    if (installed) {
                        await this.postCapabilities();
                    }
                    break;
                }
                case 'start': {
                    const preset = liveStream_1.PRESETS.find((p) => p.id === message.presetId);
                    if (!preset) {
                        return;
                    }
                    try {
                        const url = String(message.url ?? '').trim();
                        const transport = (0, liveStream_1.normalizeTransport)(message.transport);
                        const audio = message.audio !== false;
                        const playlistUrl = await this.manager.start(preset, url, transport, audio);
                        this.lastStart = { presetId: preset.id, url, transport, audio };
                        this.audioFallbackUsed = false;
                        await this.post({ type: 'streamReady', presetId: preset.id, url: playlistUrl });
                        void this.probePtz(url);
                    }
                    catch (err) {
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
                    await this.handlePtz(() => this.ptz?.controller?.move(Number(message.pan) || 0, Number(message.tilt) || 0, Number(message.zoom) || 0) ?? Promise.resolve());
                    break;
                }
                case 'ptzStop': {
                    await this.handlePtz(() => this.ptz?.controller?.stop() ?? Promise.resolve());
                    break;
                }
                case 'ptzPreset': {
                    await this.handlePtz(() => this.ptz?.controller?.gotoPreset(String(message.token)) ?? Promise.resolve());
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
                    const presetIds = Array.isArray(message.presetIds)
                        ? message.presetIds
                        : liveStream_1.PRESETS.map((p) => p.id);
                    const seconds = Math.max(5, Math.min(60, Number(message.seconds) || 12));
                    const results = await this.manager.benchmark(String(message.url ?? '').trim(), presetIds, seconds, (index, total, presetId) => {
                        void this.post({ type: 'benchmarkProgress', index, total, presetId });
                    }, (0, liveStream_1.normalizeTransport)(message.transport), message.audio !== false);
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
    async retryWithoutAudio(detail) {
        const last = this.lastStart;
        if (!last || this.audioFallbackUsed || !last.audio) {
            return;
        }
        const preset = liveStream_1.PRESETS.find((p) => p.id === last.presetId);
        if (!preset) {
            return;
        }
        this.audioFallbackUsed = true;
        try {
            const playlistUrl = await this.manager.start(preset, last.url, last.transport, false);
            await this.post({ type: 'streamReady', presetId: preset.id, url: playlistUrl });
            await this.post({
                type: 'status',
                message: 'Audio track dropped — this build of VS Code cannot decode the ' +
                    `camera audio${detail ? ` (${detail})` : ''}. Video preview continues.`,
                isError: false
            });
        }
        catch (err) {
            await this.post({
                type: 'streamError',
                message: err instanceof Error ? err.message : String(err)
            });
        }
    }
    /** Asks where to save, then captures while the compute panel keeps sampling. */
    async startRecording(message) {
        const preset = liveStream_1.PRESETS.find((p) => p.id === message.presetId);
        const url = String(message.url ?? '').trim();
        if (!preset || !url) {
            return;
        }
        const seconds = Math.max(1, Math.min(3600, Number(message.seconds) || 60));
        const target = await vscode.window.showSaveDialog({
            title: 'Save camera recording',
            saveLabel: 'Start recording',
            defaultUri: vscode.Uri.file(path.join(defaultCaptureDir(), `camera-${timestampSlug()}.mkv`)),
            filters: { 'Matroska video': ['mkv'], 'All files': ['*'] }
        });
        if (!target) {
            await this.post({ type: 'recordCancelled' });
            return;
        }
        const transport = (0, liveStream_1.normalizeTransport)(message.transport);
        const audio = message.audio !== false;
        this.lastStart = { presetId: preset.id, url, transport, audio };
        try {
            const report = await this.manager.record(preset, url, transport, audio, seconds, target.fsPath);
            await this.emitReport(report, path.dirname(target.fsPath));
        }
        catch (err) {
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
    async probePtz(url, force = false) {
        const parsed = (0, ptz_1.parseCameraUrl)(url);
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
        const capability = await (0, ptz_1.detectPtz)(parsed, parsed.port ? [parsed.port] : []);
        const controller = capability.supported
            ? new ptz_1.PtzController(capability, parsed)
            : null;
        this.ptz = { capability, controller };
        let presets = [];
        if (controller) {
            try {
                presets = await controller.presets();
            }
            catch {
                presets = [];
            }
        }
        await this.post({ type: 'ptz', ...capability, presets });
    }
    async handlePtz(action) {
        if (!this.ptz?.controller) {
            return;
        }
        try {
            await action();
        }
        catch (err) {
            await this.post({
                type: 'status',
                message: `Camera control failed: ${err instanceof Error ? err.message : String(err)}`,
                isError: true
            });
        }
    }
    /** Writes the report, shows it in the panel, and offers to open the file. */
    async emitReport(report, directory) {
        let markdownPath = null;
        let jsonPath = null;
        const dir = directory ?? this.reportDir;
        const base = `compute-${timestampSlug()}`;
        try {
            const written = (0, report_1.writeReportFiles)(report, dir, base);
            markdownPath = written.markdownPath;
            jsonPath = written.jsonPath;
        }
        catch (err) {
            await this.post({
                type: 'status',
                message: `Report could not be written: ${err instanceof Error ? err.message : String(err)}`,
                isError: true
            });
        }
        await this.post({ type: 'report', report, markdownPath, jsonPath });
        if (markdownPath) {
            const choice = await vscode.window.showInformationMessage(`Compute report ready: ${path.basename(markdownPath)}`, 'Open report', 'Reveal folder');
            if (choice === 'Open report') {
                await this.openReport(markdownPath);
            }
            else if (choice === 'Reveal folder') {
                await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(markdownPath));
            }
        }
    }
    async openReport(filePath) {
        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
            await vscode.window.showTextDocument(document, { preview: true });
        }
        catch (err) {
            void vscode.window.showErrorMessage(`Could not open the report: ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    async postCapabilities() {
        const capabilities = await liveStream_1.LiveStreamManager.detectCapabilities();
        await this.post({
            type: 'capabilities',
            capabilities,
            presets: liveStream_1.PRESETS.map((p) => ({
                id: p.id,
                label: p.label,
                detail: p.detail,
                backend: p.backend
            }))
        });
    }
    async post(message) {
        try {
            await this.panel.webview.postMessage(message);
        }
        catch {
            // panel disposed
        }
    }
    buildHtml(extensionUri) {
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
exports.LiveStreamPanel = LiveStreamPanel;
/** Where a capture is offered by default: the open workspace, else home. */
function defaultCaptureDir() {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (folder) {
        return folder.uri.fsPath;
    }
    return process.env.USERPROFILE ?? process.env.HOME ?? process.cwd();
}
function timestampSlug() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return (`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`);
}
//# sourceMappingURL=liveStreamPanel.js.map