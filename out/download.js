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
exports.cancellationErrorCtor = cancellationErrorCtor;
exports.makeCancellationError = makeCancellationError;
exports.isCancellationError = isCancellationError;
exports.throwIfCancelled = throwIfCancelled;
exports.safeUnlink = safeUnlink;
exports.downloadFile = downloadFile;
exports.fetchJson = fetchJson;
exports.extractArchive = extractArchive;
exports.execFileAsync = execFileAsync;
exports.findBinaryIn = findBinaryIn;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const https = __importStar(require("https"));
const child_process_1 = require("child_process");
/**
 * Shared file download and archive extraction, used by the FFmpeg and MediaMTX
 * provisioning paths.
 */
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
function cancellationErrorCtor() {
    return vscode
        .CancellationError;
}
function makeCancellationError() {
    const Ctor = cancellationErrorCtor();
    return Ctor ? new Ctor() : new Error('cancelled');
}
function isCancellationError(err) {
    const Ctor = cancellationErrorCtor();
    return !!Ctor && err instanceof Ctor;
}
function throwIfCancelled(token) {
    if (token.isCancellationRequested) {
        throw makeCancellationError();
    }
}
function safeUnlink(file) {
    try {
        fs.rmSync(file, { force: true });
    }
    catch {
        // best effort
    }
}
/** Streams a URL to a file, reporting percentage progress and honouring cancel. */
function downloadFile(url, dest, progress, token, redirects = 0) {
    return new Promise((resolve, reject) => {
        if (token.isCancellationRequested) {
            reject(makeCancellationError());
            return;
        }
        const request = https.get(url, { headers: { 'User-Agent': 'omni-media-preview-vscode' } }, (response) => {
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
            response.on('data', (chunk) => {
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
        });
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
function fetchJson(url, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, {
            headers: {
                'User-Agent': 'omni-media-preview-vscode',
                Accept: 'application/vnd.github+json'
            }
        }, (response) => {
            const status = response.statusCode ?? 0;
            if (status >= 300 && status < 400 && response.headers.location) {
                response.resume();
                resolve(fetchJson(new URL(response.headers.location, url).toString(), timeoutMs));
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
                    resolve(JSON.parse(body));
                }
                catch (err) {
                    reject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
        request.setTimeout(timeoutMs, () => request.destroy(new Error('request timed out')));
        request.on('error', reject);
    });
}
/** Unpacks a zip or tar archive. Prefers tar.exe on Windows (no PowerShell needed). */
function extractArchive(archive, destDir, kind) {
    fs.mkdirSync(destDir, { recursive: true });
    if (process.platform === 'win32' && kind === 'zip') {
        return execFileAsync('tar.exe', ['-xf', archive, '-C', destDir], destDir).catch(() => {
            const shell = powershellPath();
            if (!shell) {
                throw new Error('neither tar.exe nor PowerShell is available to unpack the archive');
            }
            const script = `Expand-Archive -LiteralPath ${quotePowerShell(archive)} ` +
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
function powershellPath() {
    const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
    const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(candidate) ? candidate : undefined;
}
function quotePowerShell(value) {
    return `'${value.replace(/'/g, "''")}'`;
}
function execFileAsync(file, args, cwd) {
    return new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, cwd }, (err) => (err ? reject(err) : resolve()));
    });
}
/** Depth-first search for a binary by name, shallowest match first. */
function findBinaryIn(dir, binaryName, maxDepth = 4) {
    const target = binaryName.toLowerCase();
    const found = [];
    const walk = (current, level) => {
        if (level > maxDepth) {
            return;
        }
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) {
                walk(full, level + 1);
            }
            else if (entry.name.toLowerCase() === target) {
                found.push(full);
            }
        }
    };
    walk(dir, 0);
    found.sort((a, b) => a.length - b.length);
    return found[0];
}
//# sourceMappingURL=download.js.map