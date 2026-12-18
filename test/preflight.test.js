const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');

const originalResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
    if (request === 'vscode') {
        return path.join(__dirname, 'mock-vscode.js');
    }
    return originalResolveFilename.call(this, request, ...args);
};

const { normalizeTransport, PRESETS } = require('../out/liveStream.js');
const { buildConfig } = require('../out/mediamtx.js');
const { resolutionLabel, videoMetadataLabel } = require('../out/probe.js');
const { redactUrl } = require('../out/report.js');
const { parseCameraUrl } = require('../out/ptz.js');

test('camera URLs parse host, port, and encoded credentials', () => {
    assert.deepEqual(parseCameraUrl('rtsp://camera-user:p%40ss@192.0.2.10:554/live'), {
        host: '192.0.2.10',
        port: 554,
        username: 'camera-user',
        password: 'p@ss'
    });
    assert.equal(parseCameraUrl('not a camera URL'), null);
});

test('transport accepts UDP and defaults unknown values to TCP', () => {
    assert.equal(normalizeTransport('udp'), 'udp');
    assert.equal(normalizeTransport('other'), 'tcp');
});

test('video labels handle missing streams and common metadata', () => {
    assert.equal(resolutionLabel(null), '—');
    assert.equal(resolutionLabel({ width: 1920, height: 1080 }), '1920x1080');
    assert.equal(
        videoMetadataLabel({ codec: 'h264', profile: 'High', width: 1920, height: 1080 }),
        'H264 · High · FHD'
    );
});

test('report URLs redact embedded credentials', () => {
    assert.equal(redactUrl('rtsp://user:secret@camera.local:554/live'), 'rtsp://camera.local:554/live');
});

test('MediaMTX config binds local services and preserves the selected transport', () => {
    const config = buildConfig(
        { url: 'rtsp://camera.local/live', transport: 'udp' },
        8080,
        8554,
        9997
    );
    assert.match(config, /hlsAddress: 127\.0\.0\.1:8080/);
    assert.match(config, /rtspAddress: 127\.0\.0\.1:8554/);
    assert.match(config, /rtspTransport: udp/);
    assert.match(config, /api: no/);
});

test('pipeline inventory includes all configured backends', () => {
    assert.deepEqual(PRESETS.map((preset) => preset.id), [
        'copy',
        'libx264',
        'libx265',
        'nvenc',
        'gstreamer',
        'mediamtx'
    ]);
});
