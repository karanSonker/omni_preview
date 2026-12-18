// Minimal mock of the 'vscode' module so extension-host code can be loaded
// in a plain Node.js process for testing. Only surface used by the loaded
// modules (ffmpeg.ts / converter.ts / liveStream.ts) needs stubbing.
class CancellationError extends Error {
    constructor() {
        super('Canceled');
        this.name = 'CancellationError';
    }
}

module.exports = {
    window: {
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        withProgress: async (_options, task) =>
            task(
                { report() { /* no-op */ } },
                {
                    isCancellationRequested: false,
                    onCancellationRequested: () => ({ dispose() { /* no-op */ } })
                }
            )
    },
    env: {
        openExternal: async () => false
    },
    ProgressLocation: {
        Notification: 15
    },
    Uri: {
        parse: (value) => ({ scheme: 'file', fsPath: value, toString: () => value }),
        file: (value) => ({ scheme: 'file', fsPath: value, toString: () => value }),
        joinPath: (base, ...parts) => ({
            scheme: 'file',
            fsPath: require('path').join(base.fsPath, ...parts),
            toString: () => require('path').join(base.fsPath, ...parts)
        })
    },
    commands: {
        executeCommand: async () => undefined
    },
    workspace: {
        getConfiguration: () => ({ get: () => undefined })
    },
    EventEmitter: class {},
    Disposable: class {
        dispose() { /* no-op */ }
    },
    CancellationError,
    CancellationTokenSource: class {
        constructor() {
            this.token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
        }
        cancel() { this.token.isCancellationRequested = true; }
        dispose() { /* no-op */ }
    }
};
