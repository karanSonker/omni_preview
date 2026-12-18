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
exports.MediaMtxRelay = void 0;
exports.initMediamtx = initMediamtx;
exports.mediamtxBinaryName = mediamtxBinaryName;
exports.findMediamtx = findMediamtx;
exports.installMediamtx = installMediamtx;
exports.buildConfig = buildConfig;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const net = __importStar(require("net"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const http = __importStar(require("http"));
const child_process_1 = require("child_process");
const download_1 = require("./download");
/**
 * MediaMTX relay pipeline.
 *
 * MediaMTX is a standalone streaming server: it pulls the camera once and
 * republishes it without touching the codecs. That makes it the natural
 * zero-encode counterpart to `ffmpeg -c copy` in a compute comparison — it
 * costs a fraction of a core where a software encoder costs whole cores.
 *
 * Unlike FFmpeg it is not a filter graph; it is configured with a YAML file and
 * exposes its own HLS endpoint.
 */
const MANAGED_SUBDIR = 'mediamtx';
const MARKER_FILE = 'mediamtx.path';
const MANAGED_VERSION_DIR = 'bundled';
const CONFIG_NAME = 'omni-mediamtx.yml';
/** MediaMTX rejects a config that starts with a UTF-8 BOM. */
const UTF8_NO_BOM = 'utf8';
let managedRoot = null;
let cachedPath;
function initMediamtx(context) {
    managedRoot = path.join(context.globalStorageUri.fsPath, MANAGED_SUBDIR);
    cachedPath = undefined;
}
function mediamtxBinaryName() {
    return process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx';
}
/**
 * Locates MediaMTX: PATH, then a previously downloaded copy, then the copy
 * bundled with the extension for development.
 */
async function findMediamtx(refresh = false) {
    if (!refresh && cachedPath && fs.existsSync(cachedPath)) {
        return cachedPath;
    }
    cachedPath = undefined;
    const onPath = await findOnPath();
    if (onPath) {
        cachedPath = onPath;
        return cachedPath;
    }
    const managed = readManagedPath();
    if (managed) {
        cachedPath = managed;
        return cachedPath;
    }
    return undefined;
}
/** Downloads MediaMTX into extension storage. */
async function installMediamtx() {
    const root = managedRoot ?? path.join(os.tmpdir(), 'omni-media-mediamtx');
    try {
        const binary = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Installing MediaMTX for Omni Media Preview',
            cancellable: true
        }, async (progress, token) => {
            progress.report({ message: 'looking up the latest release…' });
            const source = await resolveDownload();
            const destDir = path.join(root, MANAGED_VERSION_DIR);
            fs.mkdirSync(destDir, { recursive: true });
            const archive = path.join(os.tmpdir(), `omni-media-mediamtx${suffixFor(source.kind)}`);
            await (0, download_1.downloadFile)(source.url, archive, progress, token);
            (0, download_1.throwIfCancelled)(token);
            progress.report({ message: 'extracting…' });
            await (0, download_1.extractArchive)(archive, destDir, source.kind);
            (0, download_1.safeUnlink)(archive);
            const found = (0, download_1.findBinaryIn)(destDir, mediamtxBinaryName());
            if (!found) {
                throw new Error('archive did not contain the mediamtx binary');
            }
            if (process.platform !== 'win32') {
                fs.chmodSync(found, 0o755);
            }
            writeManagedPath(found);
            return found;
        });
        cachedPath = binary;
        void vscode.window.showInformationMessage('MediaMTX installed.');
        return binary;
    }
    catch (err) {
        if ((0, download_1.isCancellationError)(err)) {
            return undefined;
        }
        void vscode.window.showErrorMessage(`Could not install MediaMTX automatically: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}
// ---- relay -----------------------------------------------------------------
/**
 * A running MediaMTX relay. `stop()` terminates it and removes its config.
 */
class MediaMtxRelay {
    constructor(binary) {
        this.binary = binary;
        this.proc = null;
        this.configPath = null;
        this.output = '';
        this.endpoints = null;
        this.onExit = null;
    }
    /** Recent relay output, used to explain startup failures. */
    get lastOutput() {
        return this.output.trim().split(/\r?\n/).slice(-6).join('\n');
    }
    get pid() {
        return this.proc?.pid ?? 0;
    }
    get running() {
        return !!this.proc && this.proc.exitCode === null;
    }
    /** Writes a config, starts the relay and waits until HLS answers. */
    async start(options) {
        const hlsPort = options.hlsPort ?? (await getFreePort());
        const rtspPort = options.rtspPort ?? (await getFreePort());
        const apiPort = await getFreePort();
        fs.mkdirSync(options.workDir, { recursive: true });
        const configPath = path.join(options.workDir, CONFIG_NAME);
        this.configPath = configPath;
        // UTF-8 with a BOM makes MediaMTX fail with "unknown field \ufefflogLevel".
        fs.writeFileSync(configPath, buildConfig(options.source, hlsPort, rtspPort, apiPort), {
            encoding: UTF8_NO_BOM
        });
        this.endpoints = {
            hlsUrl: `http://127.0.0.1:${hlsPort}/cam/index.m3u8`,
            rtspUrl: `rtsp://127.0.0.1:${rtspPort}/cam`,
            hlsPort,
            rtspPort
        };
        const proc = (0, child_process_1.spawn)(this.binary, [configPath], {
            windowsHide: true,
            cwd: options.workDir
        });
        this.proc = proc;
        // Relays log to stdout; keep a tail so a failed start can explain itself.
        const capture = (chunk) => {
            this.output = (this.output + chunk.toString()).slice(-8192);
        };
        proc.stdout?.on('data', capture);
        proc.stderr?.on('data', capture);
        proc.on('close', (code) => {
            if (this.proc === proc) {
                this.proc = null;
            }
            this.onExit?.(code);
        });
        try {
            await waitForHls(hlsPort);
        }
        catch (err) {
            const detail = this.lastOutput;
            this.stop();
            throw new Error(`${err instanceof Error ? err.message : String(err)}` +
                (detail ? `\n${detail}` : ''));
        }
        return this.endpoints;
    }
    stop() {
        const proc = this.proc;
        this.proc = null;
        if (!proc || proc.exitCode !== null) {
            this.cleanupConfig();
            return;
        }
        try {
            if (process.platform === 'win32' && proc.pid) {
                (0, child_process_1.spawn)('taskkill.exe', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
            }
            else {
                proc.kill('SIGKILL');
            }
        }
        catch {
            // already gone
        }
        this.cleanupConfig();
    }
    cleanupConfig() {
        if (this.configPath) {
            // The config embeds camera credentials, so never leave it behind.
            (0, download_1.safeUnlink)(this.configPath);
            this.configPath = null;
        }
    }
}
exports.MediaMtxRelay = MediaMtxRelay;
function buildConfig(source, hlsPort, rtspPort, apiPort) {
    return [
        'logLevel: info',
        'api: no',
        'metrics: no',
        'pprof: no',
        'playback: no',
        'rtsp: yes',
        `rtspAddress: 127.0.0.1:${rtspPort}`,
        'rtmp: no',
        'webrtc: no',
        'srt: no',
        'hls: yes',
        `hlsAddress: 127.0.0.1:${hlsPort}`,
        "hlsAllowOrigins: ['*']",
        // mpegts is H.264-only; fmp4 carries HEVC too.
        'hlsVariant: fmp4',
        'hlsAlwaysRemux: yes',
        'hlsSegmentCount: 7',
        'hlsSegmentDuration: 2s',
        `apiAddress: 127.0.0.1:${apiPort}`,
        'paths:',
        '  cam:',
        `    source: ${source.url}`,
        // Newer MediaMTX renamed these; the old names only warn but will break.
        '    rtspTransport: ' + source.transport,
        // Some cameras omit the RTP server ports in SETUP, which makes the
        // default UDP client give up ("server ports have not been provided").
        '    rtspAnyPort: yes',
        '    sourceOnDemand: no'
    ].join('\n') + '\n';
}
/** Polls the relay's HLS endpoint until the playlist exists. */
function waitForHls(port, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = () => {
            // MediaMTX answers the playlist with a 302 to a session-scoped URL,
            // so redirects have to be followed before the body is read.
            fetchPlaylist(port, '/cam/index.m3u8', 4)
                .then((result) => {
                if (result.status === 200 && result.body.includes('#EXTM3U')) {
                    resolve();
                }
                else {
                    retry();
                }
            })
                .catch(retry);
        };
        const retry = () => {
            if (Date.now() > deadline) {
                reject(new Error('MediaMTX did not start serving the stream. Check the camera URL and its transport setting.'));
                return;
            }
            setTimeout(attempt, 500);
        };
        attempt();
    });
}
function fetchPlaylist(port, requestPath, redirectsLeft) {
    return new Promise((resolve, reject) => {
        const request = http.get({ host: '127.0.0.1', port, path: requestPath, timeout: 2500 }, (response) => {
            const status = response.statusCode ?? 0;
            if (status >= 300 && status < 400 && response.headers.location && redirectsLeft > 0) {
                response.resume();
                const next = new URL(response.headers.location, `http://127.0.0.1:${port}`);
                fetchPlaylist(port, next.pathname + next.search, redirectsLeft - 1).then(resolve, reject);
                return;
            }
            let body = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => (body += chunk));
            response.on('end', () => resolve({ status, body }));
        });
        request.on('timeout', () => request.destroy(new Error('timeout')));
        request.on('error', reject);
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
function findOnPath() {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    return new Promise((resolve) => {
        (0, child_process_1.execFile)(command, [mediamtxBinaryName()], { windowsHide: true }, (err, stdout) => {
            if (err) {
                resolve(undefined);
                return;
            }
            const first = String(stdout ?? '')
                .split(/\r?\n/)
                .map((line) => line.trim())
                .find((line) => line.length > 0);
            resolve(first || undefined);
        });
    });
}
function readManagedPath() {
    const roots = [managedRoot, path.join(os.tmpdir(), 'omni-media-mediamtx')].filter((value) => !!value);
    for (const root of roots) {
        try {
            const recorded = fs.readFileSync(path.join(root, MARKER_FILE), 'utf8').trim();
            if (recorded && fs.existsSync(recorded)) {
                return recorded;
            }
        }
        catch {
            // not installed here
        }
        const scanned = (0, download_1.findBinaryIn)(path.join(root, MANAGED_VERSION_DIR), mediamtxBinaryName());
        if (scanned) {
            return scanned;
        }
    }
    return undefined;
}
function writeManagedPath(binary) {
    if (!managedRoot) {
        return;
    }
    try {
        fs.mkdirSync(managedRoot, { recursive: true });
        fs.writeFileSync(path.join(managedRoot, MARKER_FILE), binary);
    }
    catch {
        // the marker is only a cache
    }
}
/**
 * Resolves the newest MediaMTX release asset for this platform.
 *
 * Release asset names embed the version (`mediamtx_v1.21.2_windows_amd64.zip`),
 * so the redirect-style `/latest/download/<name>` URL cannot be used — the
 * release has to be looked up first.
 */
async function resolveDownload() {
    const suffix = platformSuffix();
    const release = await (0, download_1.fetchJson)('https://api.github.com/repos/bluenviron/mediamtx/releases/latest');
    const asset = (release.assets ?? []).find((entry) => entry.name.endsWith(suffix));
    if (!asset) {
        throw new Error(`no MediaMTX build found for ${suffix.replace(/^_/, '')}`);
    }
    return {
        url: asset.browser_download_url,
        kind: suffix.endsWith('.zip') ? 'zip' : 'tar.gz'
    };
}
function platformSuffix() {
    if (process.platform === 'win32' && process.arch === 'x64') {
        return '_windows_amd64.zip';
    }
    if (process.platform === 'win32' && process.arch === 'arm64') {
        return '_windows_arm64.zip';
    }
    if (process.platform === 'linux' && process.arch === 'x64') {
        return '_linux_amd64.tar.gz';
    }
    if (process.platform === 'linux' && process.arch === 'arm64') {
        return '_linux_arm64.tar.gz';
    }
    if (process.platform === 'darwin' && process.arch === 'arm64') {
        return '_darwin_arm64.tar.gz';
    }
    if (process.platform === 'darwin') {
        return '_darwin_amd64.tar.gz';
    }
    throw new Error(`unsupported platform ${process.platform}/${process.arch}`);
}
function suffixFor(kind) {
    return kind === 'zip' ? '.zip' : '.tar.gz';
}
//# sourceMappingURL=mediamtx.js.map