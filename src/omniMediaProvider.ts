import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { convertTo } from './converter';

/** Minimal custom document model for a binary media file. */
class OmniMediaDocument implements vscode.CustomDocument {
    public readonly uri: vscode.Uri;

    constructor(uri: vscode.Uri) {
        this.uri = uri;
    }

    public dispose(): void {
        // Nothing to clean up.
    }
}

/**
 * Read-only custom editor that renders any media file in a webview.
 *
 * Strategy (all client-side, no binary bundled with the extension):
 *  - Images (SVG, TIFF, HEIC/HEIF, PSD, PNM, AVIF): decoded in the webview
 *    with small JS/WASM libraries loaded from a CDN on first use.
 *  - Videos (AVI, MKV, MOV, WMV, FLV, ...): the webview first tries native
 *    HTML5 playback; if the codec is unsupported it transcodes the file to
 *    H.264/MP4 in the browser with ffmpeg.wasm.
 */
export class OmniMediaProvider implements vscode.CustomReadonlyEditorProvider {
    constructor(private readonly extensionUri: vscode.Uri) {}

    public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
        return new OmniMediaDocument(uri);
    }

    public resolveCustomEditor(
        document: vscode.CustomDocument,
        webviewPanel: vscode.WebviewPanel,
        _token: vscode.CancellationToken
    ): void {
        const webview = webviewPanel.webview;
        webview.options = {
            enableScripts: true,
            // Allow the webview to load both the bundled assets and the
            // media file itself (the document's own folder).
            localResourceRoots: [
                this.extensionUri,
                vscode.Uri.file(path.dirname(document.uri.fsPath))
            ]
        };

        webview.html = this.buildHtml(webview);

        const sendFile = async (): Promise<void> => {
            try {
                await webview.postMessage({
                    type: 'setFile',
                    uri: webview.asWebviewUri(document.uri).toString(),
                    name: path.basename(document.uri.fsPath),
                    ext: path.extname(document.uri.fsPath).slice(1).toLowerCase()
                });
            } catch {
                // Panel may have been disposed between messages.
            }
        };

        webview.onDidReceiveMessage(async (message) => {
            switch (message?.type) {
                case 'ready':
                    await sendFile();
                    break;
                case 'convert':
                    await convertTo(message.format, document.uri);
                    break;
                case 'openLiveStream':
                    await vscode.commands.executeCommand('omniMedia.openLiveStream');
                    break;
                default:
                    break;
            }
        });
    }

    private buildHtml(webview: vscode.Webview): string {
        const htmlPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'editor.html');
        const html = fs.readFileSync(htmlPath.fsPath, 'utf8');

        const csp = [
            "default-src 'none'",
            `img-src ${webview.cspSource} blob: data: https:`,
            `media-src ${webview.cspSource} blob: https:`,
            `script-src ${webview.cspSource} https://unpkg.com https://cdn.jsdelivr.net`,
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            'worker-src blob:',
            `connect-src ${webview.cspSource} blob: data: https:`
        ].join('; ');

        const mainJs = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, 'media', 'editor.js')
        );
        const mainCss = webview.asWebviewUri(
            vscode.Uri.joinPath(this.extensionUri, 'media', 'style.css')
        );

        return html
            .replace('${csp}', csp)
            .replace('${mainJs}', mainJs.toString())
            .replace('${mainCss}', mainCss.toString());
    }
}
