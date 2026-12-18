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
exports.findFfmpeg = void 0;
exports.convertTo = convertTo;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const child_process_1 = require("child_process");
const ffmpeg_1 = require("./ffmpeg");
var ffmpeg_2 = require("./ffmpeg");
Object.defineProperty(exports, "findFfmpeg", { enumerable: true, get: function () { return ffmpeg_2.findFfmpeg; } });
/**
 * Converts a media file to MP4 / WebM / PNG with FFmpeg.
 *
 * FFmpeg is optional: previewing works without it (the webview transcodes
 * in-browser). When a conversion is requested and FFmpeg is missing, a private
 * copy is downloaded into extension storage so nothing has to be installed by hand.
 */
async function convertTo(target, source) {
    if (!source) {
        source = vscode.window.activeTextEditor?.document.uri;
    }
    if (!source || source.scheme !== 'file') {
        void vscode.window.showWarningMessage('Open the media file you want to convert first.');
        return;
    }
    const ffmpeg = await (0, ffmpeg_1.ensureFfmpeg)('to save a converted copy');
    if (!ffmpeg) {
        return;
    }
    const outputPath = getOutputPath(source.fsPath, target);
    const args = buildArgs(source.fsPath, outputPath, target);
    try {
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: `Converting to ${target.toUpperCase()}…`
        }, (progress) => runFfmpeg(ffmpeg, args, progress));
        void vscode.window.showInformationMessage(`Conversion complete: ${path.basename(outputPath)}`);
    }
    catch (err) {
        void vscode.window.showErrorMessage(`Conversion failed: ${err instanceof Error ? err.message : String(err)}`);
    }
}
/** Builds a non-clobbering output path next to the source file. */
function getOutputPath(sourcePath, target) {
    const dir = path.dirname(sourcePath);
    const base = path.basename(sourcePath, path.extname(sourcePath));
    let output = path.join(dir, `${base}.${target}`);
    let counter = 1;
    while (fs.existsSync(output)) {
        output = path.join(dir, `${base} (${counter++}).${target}`);
    }
    return output;
}
function buildArgs(input, output, target) {
    const common = ['-hide_banner', '-y', '-i', input];
    switch (target) {
        case 'mp4':
            return [
                ...common,
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
                '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', '-b:a', '160k',
                '-movflags', '+faststart',
                output
            ];
        case 'webm':
            return [
                ...common,
                '-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0',
                '-c:a', 'libopus', '-b:a', '128k',
                output
            ];
        case 'png':
            return [...common, '-frames:v', '1', output];
    }
}
function runFfmpeg(ffmpeg, args, progress) {
    return new Promise((resolve, reject) => {
        const child = (0, child_process_1.spawn)(ffmpeg, args, { windowsHide: true });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
            const matches = stderr.match(/time=(\S+)/g);
            if (matches && matches.length > 0) {
                progress.report({
                    message: `processed ${matches[matches.length - 1].slice(5)}`
                });
            }
        });
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
            if (code === 0) {
                resolve();
            }
            else {
                reject(new Error(`ffmpeg exited with code ${code}. ${stderr.slice(-500)}`));
            }
        });
    });
}
//# sourceMappingURL=converter.js.map