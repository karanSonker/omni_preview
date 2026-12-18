import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { ensureFfmpeg } from './ffmpeg';

export { findFfmpeg } from './ffmpeg';

type ConvertTarget = 'mp4' | 'webm' | 'png';

/**
 * Converts a media file to MP4 / WebM / PNG with FFmpeg.
 *
 * FFmpeg is optional: previewing works without it (the webview transcodes
 * in-browser). When a conversion is requested and FFmpeg is missing, a private
 * copy is downloaded into extension storage so nothing has to be installed by hand.
 */
export async function convertTo(target: ConvertTarget, source?: vscode.Uri): Promise<void> {
    if (!source) {
        source = vscode.window.activeTextEditor?.document.uri;
    }
    if (!source || source.scheme !== 'file') {
        void vscode.window.showWarningMessage(
            'Open the media file you want to convert first.'
        );
        return;
    }

    const ffmpeg = await ensureFfmpeg('to save a converted copy');
    if (!ffmpeg) {
        return;
    }

    const outputPath = getOutputPath(source.fsPath, target);
    const args = buildArgs(source.fsPath, outputPath, target);

    try {
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: `Converting to ${target.toUpperCase()}…`
            },
            (progress) => runFfmpeg(ffmpeg, args, progress)
        );
        void vscode.window.showInformationMessage(
            `Conversion complete: ${path.basename(outputPath)}`
        );
    } catch (err) {
        void vscode.window.showErrorMessage(
            `Conversion failed: ${err instanceof Error ? err.message : String(err)}`
        );
    }
}

/** Builds a non-clobbering output path next to the source file. */
function getOutputPath(sourcePath: string, target: ConvertTarget): string {
    const dir = path.dirname(sourcePath);
    const base = path.basename(sourcePath, path.extname(sourcePath));
    let output = path.join(dir, `${base}.${target}`);
    let counter = 1;
    while (fs.existsSync(output)) {
        output = path.join(dir, `${base} (${counter++}).${target}`);
    }
    return output;
}

function buildArgs(input: string, output: string, target: ConvertTarget): string[] {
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

function runFfmpeg(
    ffmpeg: string,
    args: string[],
    progress: vscode.Progress<{ message?: string }>
): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, args, { windowsHide: true });
        let stderr = '';

        child.stderr.on('data', (chunk: Buffer) => {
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
            } else {
                reject(
                    new Error(
                        `ffmpeg exited with code ${code}. ${stderr.slice(-500)}`
                    )
                );
            }
        });
    });
}
