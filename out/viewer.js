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
exports.ViewerServer = void 0;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const http = __importStar(require("http"));
const net = __importStar(require("net"));
const path = __importStar(require("path"));
const liveStream_1 = require("./liveStream");
const ptz_1 = require("./ptz");
const probe_1 = require("./probe");
const report_1 = require("./report");
const ffmpeg_1 = require("./ffmpeg");
const mediamtx_1 = require("./mediamtx");
/**
 * Cameras typically take several seconds to start delivering RTP, so a short
 * comparison window is dominated by warm-up. 20 s keeps the steady state.
 */
const DEFAULT_COMPARE_SECONDS = 20;
const MAX_MESSAGE_BYTES = 1000000;
class ViewerServer {
    constructor(context) {
        this.server = null;
        this.port = 0;
        this.manager = new liveStream_1.LiveStreamManager();
        this.ptz = null;
        this.lastSpecs = null;
        this.record = {
            running: false,
            seconds: 60,
            startedAtMs: 0,
            outputPath: null,
            report: null,
            error: null,
            presetId: null
        };
        this.compare = {
            running: false,
            index: 0,
            total: 0,
            currentPresetId: null,
            rows: [],
            seconds: DEFAULT_COMPARE_SECONDS
        };
        this.lastReportFiles = null;
        this.stopCompareRequested = false;
        /** Playback URL of the running live session, so a reload can re-attach. */
        this.livePlaybackUrl = null;
        /** Live event stream for the page (server-sent events). */
        this.clients = new Set();
        this.mediaDir = vscode.Uri.joinPath(context.extensionUri, 'media').fsPath;
        this.captureDir = path.join(context.globalStorageUri.fsPath, 'captures');
        this.reportDir = path.join(context.globalStorageUri.fsPath, 'reports');
        this.manager.onStatus = (message, isError) => {
            void this.pushEvent({ kind: 'status', message, isError: !!isError });
        };
    }
    get url() {
        return `http://127.0.0.1:${this.port}/`;
    }
    get isRunning() {
        return this.server !== null;
    }
    async start() {
        if (this.server) {
            return this.url;
        }
        this.port = await getFreePort();
        const server = http.createServer((req, res) => {
            this.route(req, res).catch((err) => {
                sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
            });
        });
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.port, '127.0.0.1', resolve);
        });
        this.server = server;
        return this.url;
    }
    stop() {
        this.stopCompareRequested = true;
        void this.manager.stop();
        for (const client of this.clients) {
            try {
                client.end();
            }
            catch {
                // client already gone
            }
        }
        this.clients.clear();
        try {
            this.server?.close();
        }
        catch {
            // ignore
        }
        this.server = null;
    }
    dispose() {
        this.stop();
    }
    // ---- routing -----------------------------------------------------------
    async route(req, res) {
        const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`);
        const pathname = url.pathname;
        if (req.method === 'GET' || req.method === 'HEAD') {
            switch (pathname) {
                case '/':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer.html'), 'text/html');
                case '/viewer.css':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer.css'), 'text/css');
                case '/viewer.js':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer.js'), 'text/javascript');
                case '/viewer-storage.js':
                    return this.serveFile(res, path.join(this.mediaDir, 'viewer-storage.js'), 'text/javascript');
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
                    return this.ptzAction(res, () => this.ptz?.controller.move(Number(body.pan) || 0, Number(body.tilt) || 0, Number(body.zoom) || 0));
                case '/api/ptz/stop':
                    return this.ptzAction(res, () => this.ptz?.controller.stop());
                case '/api/ptz/preset':
                    return this.ptzAction(res, () => this.ptz?.controller.gotoPreset(String(body.token ?? '')));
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
    async capabilities() {
        const caps = await liveStream_1.LiveStreamManager.detectCapabilities();
        return {
            ...caps,
            pipelines: liveStream_1.PRESETS.map((p) => ({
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
    isAvailable(preset, caps) {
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
    async installTool(tool) {
        if (tool === 'ffmpeg') {
            const found = await (0, ffmpeg_1.ensureFfmpeg)('to run the camera pipelines');
            return { ok: !!found, tool, path: found ?? null };
        }
        if (tool === 'mediamtx') {
            const found = await (0, mediamtx_1.installMediamtx)();
            return { ok: !!found, tool, path: found ?? null };
        }
        throw new Error(`Don't know how to install "${tool}".`);
    }
    async probe(body) {
        const url = String(body.url ?? '').trim();
        const transport = (0, liveStream_1.normalizeTransport)(body.transport);
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }
        const specs = await (0, probe_1.probeStream)(url, transport);
        this.lastSpecs = specs;
        return specs;
    }
    async probePtz(body) {
        // Falling back to the running session means the page can restore camera
        // controls without ever holding the camera password itself.
        const url = String(body.url ?? '').trim() || this.manager.activeInputUrl || '';
        const parsed = (0, ptz_1.parseCameraUrl)(url);
        if (!parsed) {
            this.ptz = null;
            return { supported: false, reason: 'camera URL not understood' };
        }
        const capability = await (0, ptz_1.detectPtz)(parsed, parsed.port ? [parsed.port] : []);
        if (!capability.supported) {
            this.ptz = null;
            return capability;
        }
        const controller = new ptz_1.PtzController(capability, parsed);
        this.ptz = { capability, controller };
        let presets = [];
        try {
            presets = await controller.presets();
        }
        catch {
            presets = [];
        }
        return { ...capability, presets };
    }
    async ptzAction(res, action) {
        if (!this.ptz) {
            sendJson(res, 409, { error: 'This camera does not expose PTZ control.' });
            return;
        }
        try {
            await action();
            sendJson(res, 200, { ok: true });
        }
        catch (err) {
            sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
        }
    }
    /**
     * Refuses to start work that would silently destroy a capture in flight.
     *
     * Every pipeline start calls `stop()` first, so without this a stray click
     * would truncate a running recording and leave a 0-byte file behind.
     */
    assertIdle(action, allowLive = false) {
        if (this.record.running) {
            throw new Error(`A recording is in progress. Press Stop before ${action}, otherwise the ` +
                'recording would be lost.');
        }
        if (this.compare.running) {
            throw new Error(`A pipeline comparison is in progress. Press Stop before ${action}.`);
        }
        if (!allowLive && this.manager.activePresetId !== null) {
            throw new Error(`A live stream is running. Press Stop before ${action}, otherwise the ` +
                'live view would be lost.');
        }
    }
    async startLive(body) {
        // Replacing one live pipeline with another is fine; killing a capture is not.
        this.assertIdle('starting a live stream', true);
        const preset = this.findPreset(body.presetId);
        const url = String(body.url ?? '').trim();
        const playbackUrl = await this.manager.start(preset, url, (0, liveStream_1.normalizeTransport)(body.transport), body.audio !== false);
        this.livePlaybackUrl = playbackUrl;
        return { url: playbackUrl, presetId: preset.id };
    }
    startRecord(body) {
        this.assertIdle('starting a recording');
        const preset = this.findPreset(body.presetId);
        const url = String(body.url ?? '').trim();
        const seconds = Math.max(5, Math.min(3600, Number(body.seconds) || 60));
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }
        fs.mkdirSync(this.captureDir, { recursive: true });
        const outputPath = path.join(this.captureDir, `capture-${timestampSlug()}.mkv`);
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
            .record(preset, url, (0, liveStream_1.normalizeTransport)(body.transport), body.audio !== false, seconds, outputPath)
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
    startCompare(body) {
        this.assertIdle('starting a comparison');
        const url = String(body.url ?? '').trim();
        if (!url) {
            throw new Error('Enter a camera URL first.');
        }
        const transport = (0, liveStream_1.normalizeTransport)(body.transport);
        const audio = body.audio !== false;
        const seconds = Math.max(5, Math.min(120, Number(body.seconds) || DEFAULT_COMPARE_SECONDS));
        const ids = Array.isArray(body.presetIds) && body.presetIds.length
            ? body.presetIds.map(String)
            : liveStream_1.PRESETS.map((p) => p.id);
        const presets = liveStream_1.PRESETS.filter((p) => ids.includes(p.id));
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
    async runCompare(presets, url, transport, audio, seconds) {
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
                const caps = await liveStream_1.LiveStreamManager.detectCapabilities();
                if ((preset.backend === 'gstreamer' && !caps.gstreamer) ||
                    (preset.backend === 'mediamtx' && !caps.mediamtx)) {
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
                    const report = await this.manager.record(preset, url, transport, audio, seconds, outputPath);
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
                            const specs = await (0, probe_1.probeFile)(outputPath);
                            row.resolution = (0, probe_1.resolutionLabel)(specs.video);
                            row.metadata = (0, probe_1.videoMetadataLabel)(specs.video);
                        }
                        catch {
                            row.resolution = '—';
                        }
                    }
                }
                catch (err) {
                    if (row) {
                        row.status = 'failed';
                        row.detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
                    }
                }
            }
        }
        finally {
            this.compare.running = false;
            this.compare.currentPresetId = null;
            try {
                fs.rmSync(scratch, { recursive: true, force: true });
            }
            catch {
                // best effort
            }
            void this.pushEvent({ kind: 'compare-done' });
        }
    }
    metricsPayload() {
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
    recordPayload() {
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
    reportPayload() {
        const report = this.record.report ?? this.manager.currentReport();
        return {
            report,
            markdown: report ? (0, report_1.reportToMarkdown)(report) : null,
            markdownUrl: this.lastReportFiles ? '/download/report?format=md' : null,
            jsonUrl: this.lastReportFiles ? '/download/report?format=json' : null
        };
    }
    async storeReport(report, baseName) {
        try {
            this.lastReportFiles = (0, report_1.writeReportFiles)(report, this.reportDir, baseName);
        }
        catch {
            this.lastReportFiles = null;
        }
    }
    serveCapture(res) {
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
    serveReport(res, format) {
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
    serveFile(res, file, contentType) {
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
    openEventStream(res) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-store',
            Connection: 'keep-alive'
        });
        res.write('retry: 2000\n\n');
        this.clients.add(res);
        res.on('close', () => this.clients.delete(res));
    }
    async pushEvent(payload) {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const client of this.clients) {
            try {
                client.write(frame);
            }
            catch {
                this.clients.delete(client);
            }
        }
    }
    findPreset(value) {
        const preset = liveStream_1.PRESETS.find((p) => p.id === String(value));
        if (!preset) {
            throw new Error(`unknown pipeline "${String(value)}"`);
        }
        return preset;
    }
}
exports.ViewerServer = ViewerServer;
// ---- helpers ---------------------------------------------------------------
function sendJson(res, status, payload) {
    const body = JSON.stringify(payload ?? null);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}
function readJsonBody(req) {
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
            }
            catch {
                resolve({});
            }
        });
        req.on('error', () => resolve({}));
    });
}
function getFreePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            server.close(() => resolve(address.port));
        });
    });
}
function timestampSlug() {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return (`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`);
}
function formatBytes(bytes) {
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
}
//# sourceMappingURL=viewer.js.map