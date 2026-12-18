import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import {
    ArchiveKind,
    downloadFile,
    extractArchive,
    findBinaryIn as findBinaryInShared,
    isCancellationError,
    makeCancellationError,
    safeUnlink,
    throwIfCancelled
} from './download';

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

export const FFMPEG_DOWNLOAD_PAGE = 'https://ffmpeg.org/download.html';

const MANAGED_SUBDIR = 'ffmpeg';
const MARKER_FILE = 'ffmpeg.path';
const MANAGED_VERSION_DIR = 'bundled';
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

interface DownloadSource {
    url: string;
    kind: ArchiveKind;
    approxMB: number;
}

let managedRoot: string | null = null;
let cachedPath: string | undefined;

/** Binds the extension's global storage so a managed FFmpeg can be stored. */
export function initFfmpeg(context: vscode.ExtensionContext): void {
    managedRoot = path.join(context.globalStorageUri.fsPath, MANAGED_SUBDIR);
    cachedPath = undefined;
}

export function ffmpegBinaryName(): string {
    return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

/** The ffprobe that ships alongside the resolved FFmpeg. */
export function ffprobePath(ffmpeg: string): string {
    const name = path.basename(ffmpeg).replace(/^ffmpeg/i, 'ffprobe');
    return path.join(path.dirname(ffmpeg), name);
}

/**
 * Locates an FFmpeg executable: setting override, then the managed copy, then
 * PATH. The result is cached; pass `refresh` after an install or a setting
 * change.
 */
export async function findFfmpeg(refresh = false): Promise<string | undefined> {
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
export async function ensureFfmpeg(reason?: string): Promise<string | undefined> {
    const existing = await findFfmpeg();
    if (existing) {
        return existing;
    }
    if (!canPrompt()) {
        return undefined;
    }

    const sources = downloadSources();
    if (!sources.length) {
        const action = await vscode.window.showErrorMessage(
            `FFmpeg is required${reason ? ` ${reason}` : ''} and no automatic ` +
                `download is available for ${process.platform}/${process.arch}. Please install it manually.`,
            'Open download page'
        );
        if (action === 'Open download page') {
            await vscode.env.openExternal(vscode.Uri.parse(FFMPEG_DOWNLOAD_PAGE));
        }
        return undefined;
    }

    const size = sources[0].approxMB;
    const choice = await vscode.window.showWarningMessage(
        `FFmpeg is required${reason ? ` ${reason}` : ''}, but it is not installed. ` +
            `Download a private copy (~${size} MB) into this extension's storage? ` +
            `Nothing is added to your system PATH.`,
        'Download FFmpeg',
        'Open download page',
        'Cancel'
    );
    if (choice === 'Open download page') {
        await vscode.env.openExternal(vscode.Uri.parse(FFMPEG_DOWNLOAD_PAGE));
        return undefined;
    }
    if (choice !== 'Download FFmpeg') {
        return undefined;
    }
    return installFfmpeg();
}

/** Downloads and unpacks FFmpeg into extension storage. */
export async function installFfmpeg(): Promise<string | undefined> {
    const sources = downloadSources();
    if (!sources.length) {
        void vscode.window.showErrorMessage(
            `No FFmpeg build is available for ${process.platform}/${process.arch}.`
        );
        return undefined;
    }
    const root = managedRoot ?? path.join(os.tmpdir(), 'omni-media-ffmpeg');

    try {
        const binary = await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Installing FFmpeg for Omni Media Preview',
                cancellable: true
            },
            async (progress, token) => {
                const destDir = path.join(root, MANAGED_VERSION_DIR);
                fs.mkdirSync(destDir, { recursive: true });

                let lastError: Error | undefined;
                for (const source of sources) {
                    const archive = path.join(
                        os.tmpdir(),
                        `omni-media-ffmpeg${path.extname(source.url)}`
                    );
                    try {
                        progress.report({ message: 'downloading…' });
                        await downloadFile(source.url, archive, progress, token);
                        throwIfCancelled(token);

                        progress.report({ message: 'extracting…' });
                        await extractArchive(archive, destDir, source.kind);
                        safeUnlink(archive);

                        const found = findBinaryIn(destDir);
                        if (!found) {
                            throw new Error('archive did not contain an FFmpeg binary');
                        }
                        if (process.platform !== 'win32') {
                            fs.chmodSync(found, 0o755);
                        }
                        try {
                            await verifyFfmpeg(found);
                        } catch (err) {
                            safeUnlink(found);
                            throw err;
                        }
                        writeManagedPath(found);
                        return found;
                    } catch (err) {
                        safeUnlink(archive);
                        if (token.isCancellationRequested) {
                            throw err;
                        }
                        lastError = err instanceof Error ? err : new Error(String(err));
                    }
                }
                throw lastError ?? new Error('download failed');
            }
        );

        cachedPath = binary;
        void vscode.window.showInformationMessage(
            'FFmpeg installed. Preview, conversions and the Live Stream Lab are ready.'
        );
        return binary;
    } catch (err) {
        if (isCancellationError(err)) {
            return undefined;
        }
        void vscode.window.showErrorMessage(
            `Could not install FFmpeg automatically: ${
                err instanceof Error ? err.message : String(err)
            }. You can install it manually from ${FFMPEG_DOWNLOAD_PAGE}.`
        );
        return undefined;
    }
}

/** True when a private copy is present (i.e. the download was already done). */
export function hasManagedFfmpeg(): boolean {
    return readManagedPath() !== undefined;
}

// ---- internals -------------------------------------------------------------

function canPrompt(): boolean {
    return (
        typeof vscode?.window?.showWarningMessage === 'function' &&
        typeof vscode?.window?.withProgress === 'function'
    );
}

function configuredPath(): string | undefined {
    const value = vscode.workspace?.getConfiguration?.('omniMedia')?.get<string>('ffmpegPath');
    if (!value) {
        return undefined;
    }
    const expanded = value.trim().replace(/^~(?=[\\/]|$)/, os.homedir());
    return fs.existsSync(expanded) ? expanded : undefined;
}

function readManagedPath(): string | undefined {
    if (!managedRoot) {
        return undefined;
    }
    try {
        const recorded = fs.readFileSync(path.join(managedRoot, MARKER_FILE), 'utf8').trim();
        if (recorded && fs.existsSync(recorded)) {
            return recorded;
        }
    } catch {
        // not installed yet
    }
    const scanned = findBinaryIn(path.join(managedRoot, MANAGED_VERSION_DIR));
    return scanned;
}

function writeManagedPath(binary: string): void {
    if (!managedRoot) {
        return;
    }
    try {
        fs.mkdirSync(managedRoot, { recursive: true });
        fs.writeFileSync(path.join(managedRoot, MARKER_FILE), binary);
    } catch {
        // the path cache is an optimisation only
    }
}

function findOnPath(): Promise<string | undefined> {
    const command = process.platform === 'win32' ? 'where.exe' : 'which';
    return new Promise((resolve) => {
        execFile(command, [ffmpegBinaryName()], { windowsHide: true }, (err, stdout) => {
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

function findBinaryIn(dir: string, maxDepth = 4): string | undefined {
    return findBinaryInShared(dir, ffmpegBinaryName(), maxDepth);
}

function downloadSources(
    platform: string = process.platform,
    arch: string = process.arch
): DownloadSource[] {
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

export function getLinuxDownloadUrls(arch: string): string[] {
    return downloadSources('linux', arch).map((source) => source.url);
}

export async function verifyFfmpeg(
    binary: string,
    runVersion: (binary: string) => Promise<string> = runFfmpegVersion
): Promise<void> {
    let output: string;
    try {
        output = await runVersion(binary);
    } catch (err) {
        throw new Error(
            `Downloaded FFmpeg is not runnable: ${
                err instanceof Error ? err.message : String(err)
            }`
        );
    }
    if (!output.includes('ffmpeg version')) {
        throw new Error('Downloaded executable did not identify itself as FFmpeg.');
    }
}

function runFfmpegVersion(binary: string): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(
            binary,
            ['-version'],
            { windowsHide: true, timeout: 15000, encoding: 'utf8' },
            (err, stdout, stderr) => {
                if (err) {
                    reject(err);
                    return;
                }
                resolve(`${stdout}${stderr}`);
            }
        );
    });
}
