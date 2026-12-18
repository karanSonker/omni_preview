import * as vscode from 'vscode';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { spawn, execFile, ChildProcess } from 'child_process';
import {
    ArchiveKind,
    downloadFile,
    extractArchive,
    fetchJson,
    findBinaryIn,
    isCancellationError,
    safeUnlink,
    throwIfCancelled
} from './download';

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

export interface MediaMtxSource {
    /** Full RTSP URL, including credentials. */
    url: string;
    transport: 'tcp' | 'udp';
}

export interface MediaMtxOptions {
    source: MediaMtxSource;
    /** HLS port to listen on; a free port is chosen when omitted. */
    hlsPort?: number;
    /** RTSP port for the relay's own output; a free port is chosen when omitted. */
    rtspPort?: number;
    workDir: string;
}

export interface MediaMtxEndpoints {
    /** HLS playlist for the browser. */
    hlsUrl: string;
    /** RTSP URL the relay republishes on, used for capture. */
    rtspUrl: string;
    hlsPort: number;
    rtspPort: number;
}

let managedRoot: string | null = null;
let cachedPath: string | undefined;

export function initMediamtx(context: vscode.ExtensionContext): void {
    managedRoot = path.join(context.globalStorageUri.fsPath, MANAGED_SUBDIR);
    cachedPath = undefined;
}

export function mediamtxBinaryName(): string {
    return process.platform === 'win32' ? 'mediamtx.exe' : 'mediamtx';
}

/**
 * Locates MediaMTX: PATH, then a previously downloaded copy, then the copy
 * bundled with the extension for development.
 */
export async function findMediamtx(refresh = false): Promise<string | undefined> {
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
export async function installMediamtx(): Promise<string | undefined> {
    const root = managedRoot ?? path.join(os.tmpdir(), 'omni-media-mediamtx');

    try {
        const binary = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Installing MediaMTX for Omni Media Preview',
                cancellable: true
            },
            async (progress, token) => {
                progress.report({ message: 'looking up the latest release…' });
                const source = await resolveDownload();
                const destDir = path.join(root, MANAGED_VERSION_DIR);
                fs.mkdirSync(destDir, { recursive: true });

                const archive = path.join(os.tmpdir(), `omni-media-mediamtx${suffixFor(source.kind)}`);
                await downloadFile(source.url, archive, progress, token);
                throwIfCancelled(token);

                progress.report({ message: 'extracting…' });
                await extractArchive(archive, destDir, source.kind);
                safeUnlink(archive);

                const found = findBinaryIn(destDir, mediamtxBinaryName());
                if (!found) {
                    throw new Error('archive did not contain the mediamtx binary');
                }
                if (process.platform !== 'win32') {
                    fs.chmodSync(found, 0o755);
                }
                writeManagedPath(found);
                return found;
            }
        );

        cachedPath = binary;
        void vscode.window.showInformationMessage('MediaMTX installed.');
        return binary;
    } catch (err) {
        if (isCancellationError(err)) {
            return undefined;
        }
        void vscode.window.showErrorMessage(
            `Could not install MediaMTX automatically: ${
                err instanceof Error ? err.message : String(err)
            }`
        );
        return undefined;
    }
}

// ---- relay -----------------------------------------------------------------

/**
 * A running MediaMTX relay. `stop()` terminates it and removes its config.
 */
export class MediaMtxRelay {
    private proc: ChildProcess | null = null;
    private configPath: string | null = null;
    private output = '';

    public endpoints: MediaMtxEndpoints | null = null;

    constructor(private readonly binary: string) {}

    /** Recent relay output, used to explain startup failures. */
    public get lastOutput(): string {
        return this.output.trim().split(/\r?\n/).slice(-6).join('\n');
    }

    public get pid(): number {
        return this.proc?.pid ?? 0;
    }

    public get running(): boolean {
        return !!this.proc && this.proc.exitCode === null;
    }

    public onExit: ((code: number | null) => void) | null = null;

    /** Writes a config, starts the relay and waits until HLS answers. */
    public async start(options: MediaMtxOptions): Promise<MediaMtxEndpoints> {
        const hlsPort = options.hlsPort ?? (await getFreePort());
        const rtspPort = options.rtspPort ?? (await getFreePort());
        const apiPort = await getFreePort();

        fs.mkdirSync(options.workDir, { recursive: true });
        const configPath = path.join(options.workDir, CONFIG_NAME);
        this.configPath = configPath;

        // UTF-8 with a BOM makes MediaMTX fail with "unknown field \ufefflogLevel".
        fs.writeFileSync(configPath, buildConfig(options.source, hlsPort, rtspPort, apiPort), {
            encoding: UTF8_NO_BOM as BufferEncoding
        });

        this.endpoints = {
            hlsUrl: `http://127.0.0.1:${hlsPort}/cam/index.m3u8`,
            rtspUrl: `rtsp://127.0.0.1:${rtspPort}/cam`,
            hlsPort,
            rtspPort
        };

        const proc = spawn(this.binary, [configPath], {
            windowsHide: true,
            cwd: options.workDir
        });
        this.proc = proc;

        // Relays log to stdout; keep a tail so a failed start can explain itself.
        const capture = (chunk: Buffer) => {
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
        } catch (err) {
            const detail = this.lastOutput;
            this.stop();
            throw new Error(
                `${err instanceof Error ? err.message : String(err)}` +
                    (detail ? `\n${detail}` : '')
            );
        }
        return this.endpoints;
    }

    public stop(): void {
        const proc = this.proc;
        this.proc = null;
        if (!proc || proc.exitCode !== null) {
            this.cleanupConfig();
            return;
        }
        try {
            if (process.platform === 'win32' && proc.pid) {
                spawn('taskkill.exe', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true });
            } else {
                proc.kill('SIGKILL');
            }
        } catch {
            // already gone
        }
        this.cleanupConfig();
    }

    private cleanupConfig(): void {
        if (this.configPath) {
            // The config embeds camera credentials, so never leave it behind.
            safeUnlink(this.configPath);
            this.configPath = null;
        }
    }
}

export function buildConfig(
    source: MediaMtxSource,
    hlsPort: number,
    rtspPort: number,
    apiPort: number
): string {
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
function waitForHls(port: number, timeoutMs = 25000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const attempt = (): void => {
            // MediaMTX answers the playlist with a 302 to a session-scoped URL,
            // so redirects have to be followed before the body is read.
            fetchPlaylist(port, '/cam/index.m3u8', 4)
                .then((result) => {
                    if (result.status === 200 && result.body.includes('#EXTM3U')) {
                        resolve();
                    } else {
                        retry();
                    }
                })
                .catch(retry);
        };
        const retry = (): void => {
            if (Date.now() > deadline) {
                reject(
                    new Error(
                        'MediaMTX did not start serving the stream. Check the camera URL and its transport setting.'
                    )
                );
                return;
            }
            setTimeout(attempt, 500);
        };
        attempt();
    });
}

function fetchPlaylist(
    port: number,
    requestPath: string,
    redirectsLeft: number
): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const request = http.get(
            { host: '127.0.0.1', port, path: requestPath, timeout: 2500 },
            (response) => {
                const status = response.statusCode ?? 0;
                if (status >= 300 && status < 400 && response.headers.location && redirectsLeft > 0) {
                    response.resume();
                    const next = new URL(response.headers.location, `http://127.0.0.1:${port}`);
                    fetchPlaylist(port, next.pathname + next.search, redirectsLeft - 1).then(
                        resolve,
                        reject
                    );
                    return;
                }
                let body = '';
                response.setEncoding('utf8');
                response.on('data', (chunk) => (body += chunk));
                response.on('end', () => resolve({ status, body }));
            }
        );
        request.on('timeout', () => request.destroy(new Error('timeout')));
        request.on('error', reject);
    });
}

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as net.AddressInfo;
            server.close(() => resolve(address.port));
        });
    });
}

function findOnPath(): Promise<string | undefined> {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    return new Promise((resolve) => {
        execFile(command, [mediamtxBinaryName()], { windowsHide: true }, (err, stdout) => {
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

function readManagedPath(): string | undefined {
    const roots = [managedRoot, path.join(os.tmpdir(), 'omni-media-mediamtx')].filter(
        (value): value is string => !!value
    );
    for (const root of roots) {
        try {
            const recorded = fs.readFileSync(path.join(root, MARKER_FILE), 'utf8').trim();
            if (recorded && fs.existsSync(recorded)) {
                return recorded;
            }
        } catch {
            // not installed here
        }
        const scanned = findBinaryIn(path.join(root, MANAGED_VERSION_DIR), mediamtxBinaryName());
        if (scanned) {
            return scanned;
        }
    }
    return undefined;
}

function writeManagedPath(binary: string): void {
    if (!managedRoot) {
        return;
    }
    try {
        fs.mkdirSync(managedRoot, { recursive: true });
        fs.writeFileSync(path.join(managedRoot, MARKER_FILE), binary);
    } catch {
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
async function resolveDownload(): Promise<{ url: string; kind: ArchiveKind }> {
    const suffix = platformSuffix();
    const release = await fetchJson<{ assets?: { name: string; browser_download_url: string }[] }>(
        'https://api.github.com/repos/bluenviron/mediamtx/releases/latest'
    );
    const asset = (release.assets ?? []).find((entry) => entry.name.endsWith(suffix));
    if (!asset) {
        throw new Error(`no MediaMTX build found for ${suffix.replace(/^_/, '')}`);
    }
    return {
        url: asset.browser_download_url,
        kind: suffix.endsWith('.zip') ? 'zip' : 'tar.gz'
    };
}

function platformSuffix(): string {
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

function suffixFor(kind: ArchiveKind): string {
    return kind === 'zip' ? '.zip' : '.tar.gz';
}
