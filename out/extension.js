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
exports.activate = activate;
exports.deactivate = deactivate;
const vscode = __importStar(require("vscode"));
const omniMediaProvider_1 = require("./omniMediaProvider");
const converter_1 = require("./converter");
const liveStreamPanel_1 = require("./liveStreamPanel");
const ffmpeg_1 = require("./ffmpeg");
const mediamtx_1 = require("./mediamtx");
const viewer_1 = require("./viewer");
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
function activate(context) {
    (0, ffmpeg_1.initFfmpeg)(context);
    (0, mediamtx_1.initMediamtx)(context);
    let viewer = null;
    const openRtspViewer = async () => {
        viewer = viewer ?? new viewer_1.ViewerServer(context);
        try {
            const url = await viewer.start();
            await vscode.env.openExternal(vscode.Uri.parse(url));
            void vscode.window.showInformationMessage(`RTSP Viewer is running at ${url} — enter your camera details there.`);
        }
        catch (err) {
            void vscode.window.showErrorMessage(`Could not start the RTSP Viewer: ${err instanceof Error ? err.message : String(err)}`);
        }
    };
    const viewerDisposable = new vscode.Disposable(() => viewer?.dispose());
    context.subscriptions.push(viewerDisposable, vscode.window.registerCustomEditorProvider('omniMedia.preview', new omniMediaProvider_1.OmniMediaProvider(context.extensionUri), {
        webviewOptions: { retainContextWhenHidden: true }
    }), vscode.commands.registerCommand('omniMedia.openWithPreview', async (uri) => {
        if (!uri) {
            uri = vscode.window.activeTextEditor?.document.uri;
        }
        if (!uri) {
            void vscode.window.showWarningMessage('Select a media file to preview first.');
            return;
        }
        await vscode.commands.executeCommand('vscode.openWith', uri, 'omniMedia.preview');
    }), vscode.commands.registerCommand('omniMedia.convertToMp4', (uri) => (0, converter_1.convertTo)('mp4', uri)), vscode.commands.registerCommand('omniMedia.convertToWebm', (uri) => (0, converter_1.convertTo)('webm', uri)), vscode.commands.registerCommand('omniMedia.convertToPng', (uri) => (0, converter_1.convertTo)('png', uri)), vscode.commands.registerCommand('omniMedia.installFfmpeg', async () => {
        const existing = await (0, ffmpeg_1.findFfmpeg)(true);
        if (existing) {
            void vscode.window.showInformationMessage(`FFmpeg is ready: ${existing}`);
            return;
        }
        await (0, ffmpeg_1.installFfmpeg)();
    }), vscode.commands.registerCommand('omniMedia.installMediamtx', async () => {
        await (0, mediamtx_1.installMediamtx)();
    }), vscode.commands.registerCommand('omniMedia.rtspViewer', openRtspViewer), vscode.commands.registerCommand('omniMedia.rtsp_preview', openRtspViewer), vscode.commands.registerCommand('omniMedia.openLiveStream', () => {
        liveStreamPanel_1.LiveStreamPanel.createOrShow(context);
    }));
}
function deactivate() {
    // The viewer server, if any, is closed by its own disposable.
}
//# sourceMappingURL=extension.js.map