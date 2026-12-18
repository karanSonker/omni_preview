const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
    if (request === 'vscode') {
        return path.join(__dirname, 'mock-vscode.js');
    }
    return originalResolveFilename.call(this, request, ...args);
};

const { getLinuxDownloadUrls, verifyFfmpeg } = require('../out/ffmpeg.js');
const { ViewerServer } = require('../out/viewer.js');

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('package manifest has release metadata', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(pkg.name);
    assert.ok(pkg.version);
    assert.equal(pkg.license, 'MIT');
    assert.equal(typeof pkg.publisher, 'string');
    assert.ok(pkg.publisher.length > 0);
    assert.match(pkg.scripts.package, /--allow-missing-repository/);
});

test('publish workflow packages the matching version before publishing', () => {
    const workflow = read('.github/workflows/publish.yml');
    assert.ok(workflow.includes('npm run package'));
    assert.ok(workflow.includes('GITHUB_REF_NAME') && workflow.includes('v$version'));
    assert.ok(
        workflow.includes(
            'extensionFile: omni-media-preview-${{ steps.extension.outputs.version }}.vsix'
        )
    );
});

test('generated and binary content is excluded from the VSIX', () => {
    const ignore = read('.vscodeignore');
    for (const pattern of [
        'node_modules/**',
        'test/**',
        'src/**',
        '.github/**',
        'ffmpeg-install/**',
        '*.zip',
        '*.vsix'
    ]) {
        assert.ok(ignore.split(/\r?\n/).includes(pattern),
            `.vscodeignore is missing ${pattern}`);
    }

    const vsce = path.join(root, 'node_modules', '@vscode', 'vsce', 'vsce');
    const output = execFileSync(process.execPath, [vsce, 'ls'], {
        cwd: root,
        encoding: 'utf8',
        windowsHide: true
    });
    assert.ok(
        output.split(/\r?\n/).includes('media/viewer-storage.js'),
        'VSIX package must include the RTSP viewer storage helper'
    );
    for (const forbidden of [
        'node_modules/',
        'test/',
        'src/',
        '.github/',
        'ffmpeg-install/',
        '.zip',
        '.vsix'
    ]) {
        assert.ok(
            !output.split(/\r?\n/).some((line) => line.includes(forbidden)),
            `VSIX package contains forbidden content matching ${forbidden}`
        );
    }
});

test('RTSP full URL credentials are not restored or persisted', () => {
    const context = { URL };
    vm.runInNewContext(read('media/viewer-storage.js'), context);
    const normalize = context.omniMediaViewerStorage.normalizeSavedForm;
    const privateForm = normalize({
        fullUrl: 'rtsp://camera-user:secret@camera.local:554/live',
        pass: 'secret',
        rememberPass: false
    });
    assert.equal(privateForm.fullUrl, 'rtsp://camera.local:554/live');
    assert.equal(privateForm.pass, '');

    const malformedForm = normalize({
        fullUrl: 'not a valid camera URL with credentials',
        pass: 'secret',
        rememberPass: false
    });
    assert.equal(malformedForm.fullUrl, '');
    assert.equal(malformedForm.pass, '');

    const rememberedForm = normalize({
        fullUrl: 'rtsp://camera-user:secret@camera.local:554/live',
        pass: 'secret',
        rememberPass: true
    });
    assert.equal(rememberedForm.fullUrl, 'rtsp://camera-user:secret@camera.local:554/live');

    const viewer = read('media/viewer.js');
    assert.equal((viewer.match(/normalizeSavedForm\(/g) || []).length, 2);
});

test('RTSP Viewer has a registered disposal path', async () => {
    const extension = read('src/extension.ts');
    assert.match(
        extension,
        /const viewerDisposable = new vscode\.Disposable\(\(\) => viewer\?\.dispose\(\)\)/
    );
    assert.match(
        extension,
        /context\.subscriptions\.push\(\s*viewerDisposable/,
        'ViewerServer must be owned by the extension disposable lifecycle'
    );

    const server = new ViewerServer({
        extensionUri: { fsPath: root },
        globalStorageUri: { fsPath: root }
    });
    await server.start();
    assert.equal(server.isRunning, true);
    server.dispose();
    assert.equal(server.isRunning, false);
});

test('Linux FFmpeg download uses the host architecture', () => {
    assert.deepEqual(getLinuxDownloadUrls('x64'), [
        'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz',
        'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz'
    ]);
    assert.deepEqual(getLinuxDownloadUrls('arm64'), [
        'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz',
        'https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-arm64-static.tar.xz'
    ]);
    assert.deepEqual(getLinuxDownloadUrls('ia32'), []);
});

test('downloaded FFmpeg is checked for execution and identity', async () => {
    await assert.doesNotReject(
        verifyFfmpeg('ffmpeg', async () => 'ffmpeg version 9.0.1')
    );
    await assert.rejects(
        verifyFfmpeg('missing', async () => {
            throw new Error('spawn ENOENT');
        }),
        /Downloaded FFmpeg is not runnable/
    );
    await assert.rejects(
        verifyFfmpeg('other-executable', async () => 'not an FFmpeg build'),
        /did not identify itself as FFmpeg/
    );
});
