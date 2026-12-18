import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { execFile } from 'child_process';

/**
 * Shared file download and archive extraction, used by the FFmpeg and MediaMTX
 * provisioning paths.
 */

const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

export type ArchiveKind = 'zip' | 'tar.xz' | 'tar.gz';

export interface ProgressReporter {
    report(value: { message?: string; increment?: number }): void;
}

export interface CancellationErrorCtor {
    new (): Error;
}

export function cancellationErrorCtor(): CancellationErrorCtor | undefined {
    return (vscode as unknown as { CancellationError?: CancellationErrorCtor })
        .CancellationError;
}

export function makeCancellationError(): Error {
    const Ctor = cancellationErrorCtor();
    return Ctor ? new Ctor() : new Error('cancelled');
}

export function isCancellationError(err: unknown): boolean {
    const Ctor = cancellationErrorCtor();
    return !!Ctor && err instanceof Ctor;
}

export function throwIfCancelled(token: vscode.CancellationToken): void {
    if (token.isCancellationRequested) {
        throw makeCancellationError();
    }
}

export function safeUnlink(file: string): void {
    try {
        fs.rmSync(file, { force: true });
    } catch {
        // best effort
    }
}

/** Streams a URL to a file, reporting percentage progress and honouring cancel. */
export function downloadFile(
    url: string,
    dest: string,
    progress: ProgressReporter,
    token: vscode.CancellationToken,
    redirects = 0
): Promise<void> {
    return new Promise((resolve, reject) => {
        if (token.isCancellationRequested) {
            reject(makeCancellationError());
            return;
        }
        const request = https.get(
            url,
            { headers: { 'User-Agent': 'omni-media-preview-vscode' } },
            (response) => {
                const status = response.statusCode ?? 0;
                if (status >= 300 && status < 400 && response.headers.location) {
                    response.resume();
                    if (redirects >= 5) {
                        reject(new Error('too many redirects'));
                        return;
                    }
                    const next = new URL(response.headers.location, url).toString();
                    downloadFile(next, dest, progress, token, redirects + 1).then(resolve, reject);
                    return;
                }
                if (status !== 200) {
                    response.resume();
                    reject(new Error(`HTTP ${status} while downloading`));
                    return;
                }

                const total = Number(response.headers['content-length'] ?? 0);
                let received = 0;
                let lastPercent = 0;
                const file = fs.createWriteStream(dest);

                const cancel = token.onCancellationRequested(() => {
                    request.destroy();
                    file.destroy();
                    safeUnlink(dest);
                    reject(makeCancellationError());
                });

                response.on('data', (chunk: Buffer) => {
                    received += chunk.length;
                    if (total > 0) {
                        const percent = Math.floor((received / total) * 100);
                        if (percent > lastPercent) {
                            progress.report({
                                increment: percent - lastPercent,
                                message: `downloading… ${percent}%`
                            });
                            lastPercent = percent;
                        }
                    }
                });

                response.pipe(file);
                file.on('finish', () => {
                    cancel.dispose();
                    file.close((err) => (err ? reject(err) : resolve()));
                });
                file.on('error', (err) => {
                    cancel.dispose();
                    safeUnlink(dest);
                    reject(err);
                });
                response.on('error', (err) => {
                    cancel.dispose();
                    safeUnlink(dest);
                    reject(err);
                });
            }
        );

        request.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
            request.destroy(new Error('download timed out'));
        });
        request.on('error', (err) => {
            safeUnlink(dest);
            reject(err);
        });
    });
}

/** Fetches and parses a JSON document over HTTPS. */
export function fetchJson<T>(url: string, timeoutMs = 15000): Promise<T> {
    return new Promise((resolve, reject) => {
        const request = https.get(
            url,
            {
                headers: {
                    'User-Agent': 'omni-media-preview-vscode',
                    Accept: 'application/vnd.github+json'
                }
            },
            (response) => {
                const status = response.statusCode ?? 0;
                if (status >= 300 && status < 400 && response.headers.location) {
                    response.resume();
                    resolve(fetchJson<T>(new URL(response.headers.location, url).toString(), timeoutMs));
                    return;
                }
                if (status !== 200) {
                    response.resume();
                    reject(new Error(`HTTP ${status} from ${url}`));
                    return;
                }
                let body = '';
                response.setEncoding('utf8');
                response.on('data', (chunk) => (body += chunk));
                response.on('end', () => {
                    try {
                        resolve(JSON.parse(body) as T);
                    } catch (err) {
                        reject(err instanceof Error ? err : new Error(String(err)));
                    }
                });
            }
        );
        request.setTimeout(timeoutMs, () => request.destroy(new Error('request timed out')));
        request.on('error', reject);
    });
}

/** Unpacks a zip or tar archive. Prefers tar.exe on Windows (no PowerShell needed). */
export function extractArchive(
    archive: string,
    destDir: string,
    kind: ArchiveKind
): Promise<void> {
    fs.mkdirSync(destDir, { recursive: true });

    if (process.platform === 'win32' && kind === 'zip') {
        return execFileAsync('tar.exe', ['-xf', archive, '-C', destDir], destDir).catch(() => {
            const shell = powershellPath();
            if (!shell) {
                throw new Error('neither tar.exe nor PowerShell is available to unpack the archive');
            }
            const script =
                `Expand-Archive -LiteralPath ${quotePowerShell(archive)} ` +
                `-DestinationPath ${quotePowerShell(destDir)} -Force`;
            return execFileAsync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], destDir);
        });
    }
    return execFileAsync(process.platform === 'win32' ? 'tar.exe' : 'tar', [
        '-xf',
        archive,
        '-C',
        destDir
    ], destDir);
}

function powershellPath(): string | undefined {
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
    const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(candidate) ? candidate : undefined;
}

function quotePowerShell(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

export function execFileAsync(
    file: string,
    args: string[],
    cwd?: string
): Promise<void> {
    return new Promise((resolve, reject) => {
        execFile(
            file,
            args,
            { windowsHide: true, maxBuffer: 8 * 1024 * 1024, cwd },
            (err) => (err ? reject(err) : resolve())
        );
    });
}

/** Depth-first search for a binary by name, shallowest match first. */
export function findBinaryIn(dir: string, binaryName: string, maxDepth = 4): string | undefined {
    const target = binaryName.toLowerCase();
    const found: string[] = [];
    const walk = (current: string, level: number): void => {
        if (level > maxDepth) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                walk(full, level + 1);
            } else if (entry.name.toLowerCase() === target) {
                found.push(full);
            }
        }
    };
    walk(dir, 0);
    found.sort((a, b) => a.length - b.length);
    return found[0];
}
