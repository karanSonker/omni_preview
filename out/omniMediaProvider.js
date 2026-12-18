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
exports.OmniMediaProvider = void 0;
const vscode = __importStar(require("vscode"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const converter_1 = require("./converter");
/** Minimal custom document model for a binary media file. */
class OmniMediaDocument {
    constructor(uri) {
        this.uri = uri;
    }
    dispose() {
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
class OmniMediaProvider {
    constructor(extensionUri) {
        this.extensionUri = extensionUri;
    }
    openCustomDocument(uri) {
        return new OmniMediaDocument(uri);
    }
    resolveCustomEditor(document, webviewPanel, _token) {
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
        const sendFile = async () => {
            try {
                await webview.postMessage({
                    type: 'setFile',
                    uri: webview.asWebviewUri(document.uri).toString(),
                    name: path.basename(document.uri.fsPath),
                    ext: path.extname(document.uri.fsPath).slice(1).toLowerCase()
                });
            }
            catch {
                // Panel may have been disposed between messages.
            }
        };
        webview.onDidReceiveMessage(async (message) => {
            switch (message?.type) {
                case 'ready':
                    await sendFile();
                    break;
                case 'convert':
                    await (0, converter_1.convertTo)(message.format, document.uri);
                    break;
                case 'openLiveStream':
                    await vscode.commands.executeCommand('omniMedia.openLiveStream');
                    break;
                default:
                    break;
            }
        });
    }
    buildHtml(webview) {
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
        const mainJs = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'editor.js'));
        const mainCss = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'style.css'));
        return html
            .replace('${csp}', csp)
            .replace('${mainJs}', mainJs.toString())
            .replace('${mainCss}', mainCss.toString());
    }
}
exports.OmniMediaProvider = OmniMediaProvider;
//# sourceMappingURL=omniMediaProvider.js.map