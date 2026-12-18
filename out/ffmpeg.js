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
exports.FFMPEG_DOWNLOAD_PAGE = void 0;
exports.initFfmpeg = initFfmpeg;
exports.ffmpegBinaryName = ffmpegBinaryName;
exports.ffprobePath = ffprobePath;
exports.findFfmpeg = findFfmpeg;
exports.ensureFfmpeg = ensureFfmpeg;
exports.installFfmpeg = installFfmpeg;
exports.hasManagedFfmpeg = hasManagedFfmpeg;
exports.getLinuxDownloadUrls = getLinuxDownloadUrls;
exports.verifyFfmpeg = verifyFfmpeg;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const os = __importStar(require("os"));
const path = __importStar(require("path"));
const child_process_1 = require("child_process");
const download_1 = require("./download");
/**
 * FFmpeg discovery and self-provisioning.
 *
 * Resolution order:
 *   1. The `omniMedia.ffmpegPath` setting (explicit user override).
 *   2. A private copy previously downloaded into the extension's global
 *      storage by `installFfmpeg()`.
 *   3. A system installation found on PATH.
 *
 * `ensureFfmpeg()` performs the same lookup and, when nothing is found, offers
 * to download a private build so the user never has to install FFmpeg by hand.
 */
exports.FFMPEG_DOWNLOAD_PAGE = 'https://ffmpeg.org/download.html';
const MANAGED_SUBDIR = 'ffmpeg';
const MARKER_FILE = 'ffmpeg.path';
const MANAGED_VERSION_DIR = 'bundled';
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
let managedRoot = null;
let cachedPath;
/** Binds the extension's global storage so a managed FFmpeg can be stored. */
function initFfmpeg(context) {
    managedRoot = path.join(context.globalStorageUri.fsPath, MANAGED_SUBDIR);
    cachedPath = undefined;
}
function ffmpegBinaryName() {
    return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}
/** The ffprobe that ships alongside the resolved FFmpeg. */
function ffprobePath(ffmpeg) {
    const name = path.basename(ffmpeg).replace(/^ffmpeg/i, 'ffprobe');
    return path.join(path.dirname(ffmpeg), name);
}
/**
 * Locates an FFmpeg executable: setting override, then the managed copy, then
 * PATH. The result is cached; pass `refresh` after an install or a setting
 * change.
 */
async function findFfmpeg(refresh = false) {
    if (!refresh && cachedPath && fs.existsSync(cachedPath)) {
        return cachedPath;
    }
    cachedPath = undefined;
    const configured = configuredPath();
    if (configured) {
        cachedPath = configured;
        return cachedPath;
    }
    const managed = readManagedPath();
    if (managed) {
        cachedPath = managed;
        return cachedPath;
    }
    const onPath = await findOnPath();
    if (onPath) {
        cachedPath = onPath;
    }
    return cachedPath;
}
/**
 * Returns a usable FFmpeg, downloading a private copy when none is installed.
 * Returns `undefined` when the user declines or the download fails.
 */
async function ensureFfmpeg(reason) {
    const existing = await findFfmpeg();
    if (existing) {
        return existing;
    }
    if (!canPrompt()) {
        return undefined;
    }
    const sources = downloadSources();
    if (!sources.length) {
        const action = await vscode.window.showErrorMessage(`FFmpeg is required${reason ? ` ${reason}` : ''} and no automatic ` +
            `download is available for ${process.platform}/${process.arch}. Please install it manually.`, 'Open download page');
        if (action === 'Open download page') {
            await vscode.env.openExternal(vscode.Uri.parse(exports.FFMPEG_DOWNLOAD_PAGE));
        }
        return undefined;
    }
    const size = sources[0].approxMB;
    const choice = await vscode.window.showWarningMessage(`FFmpeg is required${reason ? ` ${reason}` : ''}, but it is not installed. ` +
        `Download a private copy (~${size} MB) into this extension's storage? ` +
        `Nothing is added to your system PATH.`, 'Download FFmpeg', 'Open download page', 'Cancel');
    if (choice === 'Open download page') {
        await vscode.env.openExternal(vscode.Uri.parse(exports.FFMPEG_DOWNLOAD_PAGE));
        return undefined;
    }
    if (choice !== 'Download FFmpeg') {
        return undefined;
    }
    return installFfmpeg();
}
/** Downloads and unpacks FFmpeg into extension storage. */
async function installFfmpeg() {
    const sources = downloadSources();
    if (!sources.length) {
        void vscode.window.showErrorMessage(`No FFmpeg build is available for ${process.platform}/${process.arch}.`);
        return undefined;
    }
    const root = managedRoot ?? path.join(os.tmpdir(), 'omni-media-ffmpeg');
    try {
        const binary = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Installing FFmpeg for Omni Media Preview',
            cancellable: true
        }, async (progress, token) => {
            const destDir = path.join(root, MANAGED_VERSION_DIR);
            fs.mkdirSync(destDir, { recursive: true });
            let lastError;
            for (const source of sources) {
                const archive = path.join(os.tmpdir(), `omni-media-ffmpeg${path.extname(source.url)}`);
                try {
                    progress.report({ message: 'downloading…' });
                    await (0, download_1.downloadFile)(source.url, archive, progress, token);
                    (0, download_1.throwIfCancelled)(token);
                    progress.report({ message: 'extracting…' });
                    await (0, download_1.extractArchive)(archive, destDir, source.kind);
                    (0, download_1.safeUnlink)(archive);
                    const found = findBinaryIn(destDir);
                    if (!found) {
                        throw new Error('archive did not contain an FFmpeg binary');
                    }
                    if (process.platform !== 'win32') {
                        fs.chmodSync(found, 0o755);
                    }
                    try {
                        await verifyFfmpeg(found);
                    }
                    catch (err) {
                        (0, download_1.safeUnlink)(found);
                        throw err;
                    }
                    writeManagedPath(found);
                    return found;
                }
                catch (err) {
                    (0, download_1.safeUnlink)(archive);
                    if (token.isCancellationRequested) {
                        throw err;
                    }
                    lastError = err instanceof Error ? err : new Error(String(err));
                }
            }
            throw lastError ?? new Error('download failed');
        });
        cachedPath = binary;
        void vscode.window.showInformationMessage('FFmpeg installed. Preview, conversions and the Live Stream Lab are ready.');
        return binary;
    }
    catch (err) {
        if ((0, download_1.isCancellationError)(err)) {
            return undefined;
        }
        void vscode.window.showErrorMessage(`Could not install FFmpeg automatically: ${err instanceof Error ? err.message : String(err)}. You can install it manually from ${exports.FFMPEG_DOWNLOAD_PAGE}.`);
        return undefined;
    }
}
/** True when a private copy is present (i.e. the download was already done). */
function hasManagedFfmpeg() {
    return readManagedPath() !== undefined;
}
// ---- internals -------------------------------------------------------------
function canPrompt() {
    return (typeof vscode?.window?.showWarningMessage === 'function' &&
        typeof vscode?.window?.withProgress === 'function');
}
function configuredPath() {
    const value = vscode.workspace?.getConfiguration?.('omniMedia')?.get('ffmpegPath');
    if (!value) {
        return undefined;
    }
    const expanded = value.trim().replace(/^~(?=[\\/]|$)/, os.homedir());
    return fs.existsSync(expanded) ? expanded : undefined;
}
function readManagedPath() {
    if (!managedRoot) {
        return undefined;
    }
    try {
        const recorded = fs.readFileSync(path.join(managedRoot, MARKER_FILE), 'utf8').trim();
        if (recorded && fs.existsSync(recorded)) {
            return recorded;
        }
    }
    catch {
        // not installed yet
    }
    const scanned = findBinaryIn(path.join(managedRoot, MANAGED_VERSION_DIR));
    return scanned;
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
        // the path cache is an optimisation only
    }
}
function findOnPath() {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    return new Promise((resolve) => {
        (0, child_process_1.execFile)(command, [ffmpegBinaryName()], { windowsHide: true }, (err, stdout) => {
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
function findBinaryIn(dir, maxDepth = 4) {
    return (0, download_1.findBinaryIn)(dir, ffmpegBinaryName(), maxDepth);
}
function downloadSources(platform = process.platform, arch = process.arch) {
    if (platform === 'win32') {
        return [
            {
                url: 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
                kind: 'zip',
                approxMB: 40
            },
            {
                url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip',
                kind: 'zip',
                approxMB: 80
            }
        ];
    }
    if (platform === 'darwin') {
        // evermeet builds are x86_64; they run on Apple Silicon via Rosetta 2.
        return [
            { url: 'https://evermeet.cx/ffmpeg/getrelease/zip', kind: 'zip', approxMB: 25 }
        ];
    }
    if (platform === 'linux') {
        if (arch === 'x64') {
            return [
                {
                    url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz',
                    kind: 'tar.xz',
                    approxMB: 60
                },
                {
                    url: 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz',
                    kind: 'tar.xz',
                    approxMB: 40
                }
            ];
        }
        if (arch === 'arm64') {
            return [
                {
                    url: 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz',
                    kind: 'tar.xz',
                    approxMB: 60
                },
                {
                    url: 'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz',
                    kind: 'tar.xz',
                    approxMB: 40
                }
            ];
        }
    }
    return [];
}
function getLinuxDownloadUrls(arch) {
    return downloadSources('linux', arch).map((source) => source.url);
}
async function verifyFfmpeg(binary, runVersion = runFfmpegVersion) {
    let output;
    try {
        output = await runVersion(binary);
    }
    catch (err) {
        throw new Error(`Downloaded FFmpeg is not runnable: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!output.includes('ffmpeg version')) {
        throw new Error('Downloaded executable did not identify itself as FFmpeg.');
    }
}
function runFfmpegVersion(binary) {
    return new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(binary, ['-version'], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (err, stdout, stderr) => {
            if (err) {
                reject(err);
                return;
            }
            resolve(`${stdout}${stderr}`);
        });
    });
}
//# sourceMappingURL=ffmpeg.js.map