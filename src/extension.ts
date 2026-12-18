import * as vscode from 'vscode';
import { OmniMediaProvider } from './omniMediaProvider';
import { convertTo } from './converter';
import { LiveStreamPanel } from './liveStreamPanel';
import { findFfmpeg, initFfmpeg, installFfmpeg } from './ffmpeg';
import { initMediamtx, installMediamtx } from './mediamtx';
import { ViewerServer } from './viewer';

/**
 * Omni Media Preview
 *
 * Registers:
 *  1. A read-only custom editor that previews/plays image and video formats
 *     that VS Code's built-in (Chromium-based) media preview cannot handle.
 *  2. Commands that convert media files to MP4 / WebM / PNG, and a Live Stream
 *     Lab for camera pipelines. FFmpeg is provisioned automatically into
 *     extension storage, so no system installation is required.
 *  3. An RTSP Viewer: a localhost web page for connecting to a camera,
 *     watching it live with camera control, or recording it and comparing the
 *     compute cost of every pipeline.
 */
export function activate(context: vscode.ExtensionContext): void {
    initFfmpeg(context);
    initMediamtx(context);

    let viewer: ViewerServer | null = null;
    const openRtspViewer = async (): Promise<void> => {
        viewer = viewer ?? new ViewerServer(context);
        try {
            const url = await viewer.start();
            await vscode.env.openExternal(vscode.Uri.parse(url));
            void vscode.window.showInformationMessage(
                `RTSP Viewer is running at ${url} — enter your camera details there.`
            );
        } catch (err) {
            void vscode.window.showErrorMessage(
                `Could not start the RTSP Viewer: ${
                    err instanceof Error ? err.message : String(err)
                }`
            );
        }
    };

    const viewerDisposable = new vscode.Disposable(() => viewer?.dispose());
    context.subscriptions.push(
        viewerDisposable,
        vscode.window.registerCustomEditorProvider(
            'omniMedia.preview',
            new OmniMediaProvider(context.extensionUri),
            {
                webviewOptions: { retainContextWhenHidden: true }
            }
        ),

        vscode.commands.registerCommand('omniMedia.openWithPreview', async (uri?: vscode.Uri) => {
            if (!uri) {
                uri = vscode.window.activeTextEditor?.document.uri;
            }
            if (!uri) {
                void vscode.window.showWarningMessage('Select a media file to preview first.');
                return;
            }
            await vscode.commands.executeCommand('vscode.openWith', uri, 'omniMedia.preview');
        }),

        vscode.commands.registerCommand('omniMedia.convertToMp4', (uri?: vscode.Uri) =>
            convertTo('mp4', uri)
        ),
        vscode.commands.registerCommand('omniMedia.convertToWebm', (uri?: vscode.Uri) =>
            convertTo('webm', uri)
        ),
        vscode.commands.registerCommand('omniMedia.convertToPng', (uri?: vscode.Uri) =>
            convertTo('png', uri)
        ),

        vscode.commands.registerCommand('omniMedia.installFfmpeg', async () => {
            const existing = await findFfmpeg(true);
            if (existing) {
                void vscode.window.showInformationMessage(`FFmpeg is ready: ${existing}`);
                return;
            }
            await installFfmpeg();
        }),

        vscode.commands.registerCommand('omniMedia.installMediamtx', async () => {
            await installMediamtx();
        }),

        vscode.commands.registerCommand('omniMedia.rtspViewer', openRtspViewer),
        vscode.commands.registerCommand('omniMedia.rtsp_preview', openRtspViewer),

        vscode.commands.registerCommand('omniMedia.openLiveStream', () => {
            LiveStreamPanel.createOrShow(context);
        })
    );
}

export function deactivate(): void {
    // The viewer server, if any, is closed by its own disposable.
}
