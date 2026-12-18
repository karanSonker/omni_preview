import * as vscode from 'vscode';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { AddressInfo } from 'net';
import {
    LiveStreamManager,
    PRESETS,
    PipelinePreset,
    MetricsSnapshot,
    normalizeTransport,
    RtspTransport
} from './liveStream';
import { detectPtz, parseCameraUrl, PtzCapability, PtzController } from './ptz';
import { probeFile, probeStream, resolutionLabel, StreamSpecs, videoMetadataLabel } from './probe';
import { ComputeReport, reportToMarkdown, writeReportFiles } from './report';
import { ensureFfmpeg } from './ffmpeg';
import { installMediamtx } from './mediamtx';

/**
 * RTSP Viewer: a small localhost web app.
 *
 * A browser page is a better host for this than a webview — the system browser
 * has working audio and hardware video decoders, and the page can offer plain
 * file downloads. The extension runs the pipelines and exposes them over HTTP
 * on 127.0.0.1 only.
 */

export interface CompareRow {
    presetId: string;
    label: string;
    status: 'pending' | 'running' | 'ok' | 'failed' | 'skipped';
    detail?: string;
    cpuAvg: number | null;
    cpuPeak: number | null;
    gpuAvg: number | null;
    ramAvg: number | null;
    fpsAvg: number | null;
    bitrateAvg: number | null;
    seconds: number;
    sizeBytes: number | null;
    sizeLabel: string;
    bandwidthKbps: number | null;
    resolution: string;
    metadata: string;
    speed: number | null;
}

interface RecordState {
    running: boolean;
    seconds: number;
    startedAtMs: number;
    outputPath: string | null;
    report: ComputeReport | null;
    error: string | null;
    presetId: string | null;
}

interface CompareState {
    running: boolean;
    index: number;
    total: number;
    currentPresetId: string | null;
    rows: CompareRow[];
    seconds: number;
}

/**
 * Cameras typically take several seconds to start delivering RTP, so a short
 * comparison window is dominated by warm-up. 20 s keeps the steady state.
 */
const DEFAULT_COMPARE_SECONDS = 20;
const MAX_MESSAGE_BYTES = 1_000_000;

export class ViewerServer implements vscode.Disposable {
    private server: http.Server | null = null;
    private port = 0;
    private readonly manager = new LiveStreamManager();
    private readonly captureDir: string;
    private readonly reportDir: string;
    private readonly mediaDir: string;

    private ptz: { capability: PtzCapability; controller: PtzController } | null = null;
    private lastSpecs: StreamSpecs | null = null;

    private record: RecordState = {
        running: false,
        seconds: 60,
        startedAtMs: 0,
        outputPath: null,
        report: null,
        error: null,
        presetId: null
    };

    private compare: CompareState = {
        running: false,
        index: 0,
        total: 0,
        currentPresetId: null,
        rows: [],
        seconds: DEFAULT_COMPARE_SECONDS
    };

    private lastReportFiles: { markdownPath: string; jsonPath: string } | null = null;
    private stopCompareRequested = false;
    /** Playback URL of the running live session, so a reload can re-attach. */
    private livePlaybackUrl: string | null = null;

    constructor(context: vscode.ExtensionContext) {
        this.mediaDir = vscode.Uri.joinPath(context.extensionUri, 'media').fsPath;
        this.captureDir = path.join(context.globalStorageUri.fsPath, 'captures');
        this.reportDir = path.join(context.globalStorageUri.fsPath, 'reports');

        this.manager.onStatus = (message, isError) => {
            void this.pushEvent({ kind: 'status', message, isError: !!isError });
        };
    }

    public get url(): string {
        return `http://127.0.0.1:${this.port}/`;
    }

    public get isRunning(): boolean {
        return this.server !== null;
    }

    /** Live event stream for the page (server-sent events). */
    private clients = new Set<http.ServerResponse>();

    public async start(): Promise<string> {
        if (this.server) {
            return this.url;
        }
        this.port = await getFreePort();
        const server = http.createServer((req, res) => {
            this.route(req, res).catch((err) => {
                sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.port, '127.0.0.1', resolve);
        });
        this.server = server;
        return this.url;
    }

    public stop(): void {
        this.stopCompareRequested = true;
        void this.manager.stop();
        for (const client of this.clients) {
            try {
                client.end();
            } catch {
                // client already gone
            }
        }
        this.clients.clear();
        try {
            this.server?.close();
        } catch {
            // ignore
        }
        this.server = null;
    }

    public dispose(): void {
        this.stop();
    }

    // ---- routing -----------------------------------------------------------

    private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
        const pathname = url.pathname;

        if (req.method === 'GET' || req.method === 'HEAD') {
            switch (pathname) {
                case '/':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer.html'), 'text/html');
                case '/viewer.css':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer.css'), 'text/css');
                case '/viewer.js':
                    return this.serveFile(
                        res,
                        path.join(this.mediaDir, 'viewer.js'),
                        'text/javascript'
                    );
                case '/viewer-storage.js':
                    return this.serveFile(
                        res,
                        path.join(this.mediaDir, 'viewer-storage.js'),
                        'text/javascript'
                    );
                case '/api/capabilities':
                    return sendJson(res, 200, await this.capabilities());
                case '/api/metrics':
                    return sendJson(res, 200, this.metricsPayload());
                case '/api/events':
                    return this.openEventStream(res);
                case '/api/record/status':
                    return sendJson(res, 200, this.recordPayload());
                case '/api/compare/status':
                    return sendJson(res, 200, { ...this.compare });
                case '/api/report/latest':
                    return sendJson(res, 200, this.reportPayload());
                case '/download/video':
                    return this.serveCapture(res);
                case '/download/report':
                    return this.serveReport(res, url.searchParams.get('format') ?? 'md');
                default:
                    return sendJson(res, 404, { error: 'not found' });
            }
        }

        if (req.method === 'POST') {
            const body = await readJsonBody(req);
            switch (pathname) {
                case '/api/probe':
                    return sendJson(res, 200, await this.probe(body));
                case '/api/install':
                    return sendJson(res, 200, await this.installTool(String(body.tool ?? '')));
                case '/api/ptz/probe':
                    return sendJson(res, 200, await this.probePtz(body));
                case '/api/ptz/move':
                    return this.ptzAction(res, () =>
                        this.ptz?.controller.move(
                            Number(body.pan) || 0,
                            Number(body.tilt) || 0,
                            Number(body.zoom) || 0
                        )
                    );
                case '/api/ptz/stop':
                    return this.ptzAction(res, () => this.ptz?.controller.stop());
                case '/api/ptz/preset':
                    return this.ptzAction(res, () =>
                        this.ptz?.controller.gotoPreset(String(body.token ?? ''))
                    );
                case '/api/live/start':
                    return sendJson(res, 200, await this.startLive(body));
                case '/api/live/stop':
                    await this.manager.stop();
                    this.livePlaybackUrl = null;
                    return sendJson(res, 200, { ok: true });
                case '/api/record/start':
                    return sendJson(res, 200, this.startRecord(body));
                case '/api/record/stop':
                    await this.manager.stop();
                    return sendJson(res, 200, { ok: true });
                case '/api/compare/start':
                    return sendJson(res, 200, this.startCompare(body));
                case '/api/compare/stop':
                    this.stopCompareRequested = true;
                    await this.manager.stop();
                    return sendJson(res, 200, { ok: true });
                default:
                    return sendJson(res, 404, { error: 'not found' });
            }
        }

        sendJson(res, 405, { error: 'method not allowed' });
    }

    // ---- handlers ----------------------------------------------------------

    private async capabilities(): Promise<unknown> {
        const caps = await LiveStreamManager.detectCapabilities();
        return {
            ...caps,
            pipelines: PRESETS.map((p) => ({
                id: p.id,
                label: p.label,
                detail: p.detail,
                backend: p.backend,
                // Lets the page grey out pipelines whose backend is missing
                // instead of failing only after the user presses Start.
                available: this.isAvailable(p, caps)
            })),
            compareSeconds: this.compare.seconds,
            defaultRecordSeconds: 60
        };
    }

    private isAvailable(
        preset: PipelinePreset,
        caps: { ffmpeg: string | null; gstreamer: boolean; mediamtx: boolean }
    ): boolean {
        if (preset.backend === 'ffmpeg') {
            return !!caps.ffmpeg;
        }
        if (preset.backend === 'gstreamer') {
            return caps.gstreamer;
        }
        return caps.mediamtx;
    }

    /**
     * Installs a missing optional tool on demand, so a new user never has to
     * leave the page or hunt for a download.
     */
    private async installTool(tool: string): Promise<unknown> {
        if (tool === 'ffmpeg') {
            const found = await ensureFfmpeg('to run the camera pipelines');
            return { ok: !!found, tool, path: found ?? null };
        }
        if (tool === 'mediamtx') {
            const found = await installMediamtx();
            return { ok: !!found, tool, path: found ?? null };
        }
        throw new Error(`Don't know how to install "${tool}".`);
    }

    private async probe(body: Record<string, unknown>): Promise<unknown> {        const url = String(body.url ?? '').trim();
        const transport = normalizeTransport(body.transport);
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }
        const specs = await probeStream(url, transport);
        this.lastSpecs = specs;
        return specs;
    }

    private async probePtz(body: Record<string, unknown>): Promise<unknown> {
        // Falling back to the running session means the page can restore camera
        // controls without ever holding the camera password itself.
        const url = String(body.url ?? '').trim() || this.manager.activeInputUrl || '';
        const parsed = parseCameraUrl(url);
        if (!parsed) {
            this.ptz = null;
            return { supported: false, reason: 'camera URL not understood' };
        }

        const capability = await detectPtz(parsed, parsed.port ? [parsed.port] : []);
        if (!capability.supported) {
            this.ptz = null;
            return capability;
        }
        const controller = new PtzController(capability, parsed);
        this.ptz = { capability, controller };

        let presets: { token: string; name: string }[] = [];
        try {
            presets = await controller.presets();
        } catch {
            presets = [];
        }
        return { ...capability, presets };
    }

    private async ptzAction(
        res: http.ServerResponse,
        action: () => Promise<void> | undefined
    ): Promise<void> {
        if (!this.ptz) {
            sendJson(res, 409, { error: 'This camera does not expose PTZ control.' });
            return;
        }
        try {
            await action();
            sendJson(res, 200, { ok: true });
        } catch (err) {
            sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
        }
    }

    /**
     * Refuses to start work that would silently destroy a capture in flight.
     *
     * Every pipeline start calls `stop()` first, so without this a stray click
     * would truncate a running recording and leave a 0-byte file behind.
     */
    private assertIdle(action: string, allowLive = false): void {
        if (this.record.running) {
            throw new Error(
                `A recording is in progress. Press Stop before ${action}, otherwise the ` +
                    'recording would be lost.'
            );
        }
        if (this.compare.running) {
            throw new Error(
                `A pipeline comparison is in progress. Press Stop before ${action}.`
            );
        }
        if (!allowLive && this.manager.activePresetId !== null) {
            throw new Error(
                `A live stream is running. Press Stop before ${action}, otherwise the ` +
                    'live view would be lost.'
            );
        }
    }

    private async startLive(body: Record<string, unknown>): Promise<unknown> {
        // Replacing one live pipeline with another is fine; killing a capture is not.
        this.assertIdle('starting a live stream', true);
        const preset = this.findPreset(body.presetId);
        const url = String(body.url ?? '').trim();
        const playbackUrl = await this.manager.start(
            preset,
            url,
            normalizeTransport(body.transport),
            body.audio !== false
        );
        this.livePlaybackUrl = playbackUrl;
        return { url: playbackUrl, presetId: preset.id };
    }

    private startRecord(body: Record<string, unknown>): unknown {
        this.assertIdle('starting a recording');
        const preset = this.findPreset(body.presetId);
        const url = String(body.url ?? '').trim();
        const seconds = Math.max(5, Math.min(3600, Number(body.seconds) || 60));
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }

        fs.mkdirSync(this.captureDir, { recursive: true });
        const outputPath = path.join(
            this.captureDir,
            `capture-${timestampSlug()}.mkv`
        );

        this.record = {
            running: true,
            seconds,
            startedAtMs: Date.now(),
            outputPath,
            report: null,
            error: null,
            presetId: preset.id
        };

        void this.manager
            .record(
                preset,
                url,
                normalizeTransport(body.transport),
                body.audio !== false,
                seconds,
                outputPath
            )
            .then(async (report) => {
                this.record.running = false;
                this.record.report = report;
                await this.storeReport(report, path.basename(outputPath, '.mkv'));
                void this.pushEvent({ kind: 'record-done', report });
            })
            .catch((err) => {
                this.record.running = false;
                this.record.error = err instanceof Error ? err.message : String(err);
                void this.pushEvent({ kind: 'record-error', message: this.record.error });
            });

        return { ok: true, seconds, outputPath };
    }

    private startCompare(body: Record<string, unknown>): unknown {
        this.assertIdle('starting a comparison');
        const url = String(body.url ?? '').trim();
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }
        const transport = normalizeTransport(body.transport);
        const audio = body.audio !== false;
        const seconds = Math.max(5, Math.min(120, Number(body.seconds) || DEFAULT_COMPARE_SECONDS));
        const ids = Array.isArray(body.presetIds) && body.presetIds.length
            ? body.presetIds.map(String)
            : PRESETS.map((p) => p.id);

        const presets = PRESETS.filter((p) => ids.includes(p.id));
        this.stopCompareRequested = false;
        this.compare = {
            running: true,
            index: 0,
            total: presets.length,
            currentPresetId: null,
            seconds,
            rows: presets.map((p) => ({
                presetId: p.id,
                label: p.label,
                status: 'pending',
                cpuAvg: null,
                cpuPeak: null,
                gpuAvg: null,
                ramAvg: null,
                fpsAvg: null,
                bitrateAvg: null,
                seconds,
                sizeBytes: null,
                sizeLabel: '—',
                bandwidthKbps: null,
                resolution: '—',
                metadata: '—',
                speed: null
            }))
        };

        void this.runCompare(presets, url, transport, audio, seconds);
        return { ok: true, total: presets.length, seconds };
    }

    /**
     * Records every pipeline for the same duration and fills the comparison.
     * Each output is probed so the table shows what the pipeline actually
     * produced rather than what it was asked for.
     */
    private async runCompare(
        presets: PipelinePreset[],
        url: string,
        transport: RtspTransport,
        audio: boolean,
        seconds: number
    ): Promise<void> {
        const scratch = path.join(this.captureDir, `compare-${timestampSlug()}`);
        fs.mkdirSync(scratch, { recursive: true });

        try {
            for (let i = 0; i < presets.length; i++) {
                if (this.stopCompareRequested) {
                    break;
                }
                const preset = presets[i];
                this.compare.index = i;
                this.compare.currentPresetId = preset.id;
                const row = this.compare.rows.find((r) => r.presetId === preset.id);

                // Skip pipelines whose backend is not installed, rather than
                // filling the table with five identical failures.
                const caps = await LiveStreamManager.detectCapabilities();
                if (
                    (preset.backend === 'gstreamer' && !caps.gstreamer) ||
                    (preset.backend === 'mediamtx' && !caps.mediamtx)
                ) {
                    if (row) {
                        row.status = 'skipped';
                        row.detail = `${preset.backend} is not installed`;
                    }
                    continue;
                }

                if (row) {
                    row.status = 'running';
                }
                void this.pushEvent({ kind: 'compare-progress', index: i, total: presets.length, presetId: preset.id });

                const outputPath = path.join(scratch, `${preset.id}.mkv`);
                try {
                    const report = await this.manager.record(
                        preset,
                        url,
                        transport,
                        audio,
                        seconds,
                        outputPath
                    );
                    if (row) {
                        row.status = 'ok';
                        row.cpuAvg = report.cpuPercent.avg;
                        row.cpuPeak = report.cpuPercent.peak;
                        row.gpuAvg = report.gpuPercent.avg;
                        row.ramAvg = report.ramMB.avg;
                        row.fpsAvg = report.fps.avg;
                        row.bitrateAvg = report.bitrateKbps.avg;
                        row.speed = report.speed.avg;
                        row.sizeBytes = report.outputBytes ?? null;
                    }
                    if (fs.existsSync(outputPath) && row) {
                        const size = fs.statSync(outputPath).size;
                        row.sizeBytes = size;
                        row.sizeLabel = formatBytes(size);
                        // Bits per second actually written, which is comparable
                        // across pipelines regardless of encoder.
                        row.bandwidthKbps = Math.round((size * 8) / seconds / 1000);
                        try {
                            const specs = await probeFile(outputPath);
                            row.resolution = resolutionLabel(specs.video);
                            row.metadata = videoMetadataLabel(specs.video);
                        } catch {
                            row.resolution = '—';
                        }
                    }
                } catch (err) {
                    if (row) {
                        row.status = 'failed';
                        row.detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
                    }
                }
            }
        } finally {
            this.compare.running = false;
            this.compare.currentPresetId = null;
            try {
                fs.rmSync(scratch, { recursive: true, force: true });
            } catch {
                // best effort
            }
            void this.pushEvent({ kind: 'compare-done' });
        }
    }

    private metricsPayload(): unknown {
        const session = this.manager.currentSnapshot();
        const mode = this.manager.activeMode;
        if (mode !== 'live') {
            this.livePlaybackUrl = null;
        }
        const elapsed = this.record.running
            ? (Date.now() - this.record.startedAtMs) / 1000
            : this.manager.sessionElapsedSeconds();
        return {
            active: this.manager.activePresetId !== null,
            presetId: this.manager.activePresetId,
            mode,
            elapsedSec: Math.round(elapsed * 10) / 10,
            recordSeconds: this.record.running ? this.record.seconds : null,
            // Lets a page that was reloaded mid-session pick the feed back up
            // instead of looking idle while the pipeline still runs.
            playbackUrl: mode === 'live' ? this.livePlaybackUrl : null,
            snapshot: session
        };
    }

    private recordPayload(): unknown {
        return {
            running: this.record.running,
            seconds: this.record.seconds,
            elapsedSec: this.record.running
                ? Math.round((Date.now() - this.record.startedAtMs) / 100) / 10
                : 0,
            report: this.record.report,
            error: this.record.error,
            presetId: this.record.presetId,
            downloadUrl: this.record.report ? '/download/video' : null,
            fileSize: this.record.report?.outputBytes ?? null
        };
    }

    private reportPayload(): unknown {
        const report = this.record.report ?? this.manager.currentReport();
        return {
            report,
            markdown: report ? reportToMarkdown(report) : null,
            markdownUrl: this.lastReportFiles ? '/download/report?format=md' : null,
            jsonUrl: this.lastReportFiles ? '/download/report?format=json' : null
        };
    }

    private async storeReport(report: ComputeReport, baseName: string): Promise<void> {
        try {
            this.lastReportFiles = writeReportFiles(report, this.reportDir, baseName);
        } catch {
            this.lastReportFiles = null;
        }
    }

    private serveCapture(res: http.ServerResponse): void {
        const file = this.record.outputPath;
        if (!file || !fs.existsSync(file)) {
            sendJson(res, 404, { error: 'no recording available' });
            return;
        }
        const stat = fs.statSync(file);
        res.writeHead(200, {
            'Content-Type': 'video/x-matroska',
            'Content-Length': String(stat.size),
            'Content-Disposition': `attachment; filename="${path.basename(file)}"`
        });
        fs.createReadStream(file).pipe(res);
    }

    private serveReport(res: http.ServerResponse, format: string): void {
        const files = this.lastReportFiles;
        const file = format === 'json' ? files?.jsonPath : files?.markdownPath;
        if (!file || !fs.existsSync(file)) {
            sendJson(res, 404, { error: 'no report available' });
            return;
        }
        const stat = fs.statSync(file);
        res.writeHead(200, {
            'Content-Type': format === 'json' ? 'application/json' : 'text/markdown',
            'Content-Length': String(stat.size),
            'Content-Disposition': `attachment; filename="${path.basename(file)}"`
        });
        fs.createReadStream(file).pipe(res);
    }

    private serveFile(res: http.ServerResponse, file: string, contentType: string): void {
        fs.readFile(file, (err, data) => {
            if (err) {
                sendJson(res, 404, { error: `missing ${path.basename(file)}` });
                return;
            }
            res.writeHead(200, {
                'Content-Type': `${contentType}; charset=utf-8`,
                'Cache-Control': 'no-store'
            });
            res.end(data);
        });
    }

    // ---- server-sent events ------------------------------------------------

    private openEventStream(res: http.ServerResponse): void {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
        });
        res.write('retry: 2000\n\n');
        this.clients.add(res);
        res.on('close', () => this.clients.delete(res));
    }

    private async pushEvent(payload: unknown): Promise<void> {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const client of this.clients) {
            try {
                client.write(frame);
            } catch {
                this.clients.delete(client);
            }
        }
    }

    private findPreset(value: unknown): PipelinePreset {
        const preset = PRESETS.find((p) => p.id === String(value));
        if (!preset) {
            throw new Error(`unknown pipeline "${String(value)}"`);
        }
        return preset;
    }
}

// ---- helpers ---------------------------------------------------------------

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload ?? null);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
        let body = '';
        req.on('data', (chunk) => {
            body += chunk;
            if (body.length > MAX_MESSAGE_BYTES) {
                req.destroy();
            }
        });
        req.on('end', () => {
            if (!body) {
                resolve({});
                return;
            }
            try {
                const parsed = JSON.parse(body);
                resolve(parsed && typeof parsed === 'object' ? parsed : {});
            } catch {
                resolve({});
            }
        });
        req.on('error', () => resolve({}));
    });
}

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as AddressInfo;
            server.close(() => resolve(address.port));
        });
    });
}

function timestampSlug(): string {
    const now = new Date();
    const pad = (value: number) => String(value).padStart(2, '0');
    return (
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    );
}

function formatBytes(bytes: number): string {
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}

export type { MetricsSnapshot };
