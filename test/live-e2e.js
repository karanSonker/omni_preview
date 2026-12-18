/**
 * End-to-end test for the Live Stream Lab backend.
 *
 * 1. Resolves the 'vscode' import to a local mock so extension code loads in
 *    plain Node.js.
 * 2. Starts a synthetic RTSP camera with FFmpeg (testsrc2 + sine audio).
 * 3. Runs every pipeline preset against it via LiveStreamManager and
 *    collects the metrics snapshots.
 * 4. Prints a comparison table to stdout and to test/live-e2e-results.txt.
 *
 * Usage: node test/live-e2e.js [secondsPerPreset] [rtspUrl]
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const RESULTS_FILE = path.join(__dirname, 'live-e2e-results.txt');

// Allow running against an FFmpeg install that is not on PATH
// (e.g. a winget user-scope install): FFMPEG_DIR=<root containing bin/ffmpeg.exe>
if (process.env.FFMPEG_DIR) {
    process.env.PATH =
        path.join(process.env.FFMPEG_DIR, 'bin') + path.delimiter + process.env.PATH;
}

const MEDIAMTX_DIR = path.join(__dirname, 'mediamtx');
if (fs.existsSync(path.join(MEDIAMTX_DIR, 'mediamtx.exe'))) {
    process.env.PATH = MEDIAMTX_DIR + path.delimiter + process.env.PATH;
}

function log(message) {
    const line = typeof message === 'string' ? message : JSON.stringify(message);
    fs.appendFileSync(RESULTS_FILE, line + '\n');
    console.log(line);
}

// ---- mock the vscode module -------------------------------------------------
const Module = require('module');
const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
    if (request === 'vscode') {
        return path.join(__dirname, 'mock-vscode.js');
    }
    return originalResolve.call(this, request, ...args);
};

const { LiveStreamManager, PRESETS } = require('../out/liveStream.js');
const { findFfmpeg } = require('../out/converter.js');

const SECONDS_PER_PRESET = Number(process.argv[2]) || 8;
const RTSP_URL = process.argv[3] || 'rtsp://127.0.0.1:8554/stream1';

(async () => {
    fs.writeFileSync(RESULTS_FILE, '');

    const ffmpeg = await findFfmpeg();
    log('FFmpeg path: ' + (ffmpeg || 'NOT FOUND'));
    if (!ffmpeg) {
        log('FATAL: FFmpeg not found on PATH.');
        process.exit(1);
    }

    const capabilities = await LiveStreamManager.detectCapabilities();
    log('Capabilities: ' + JSON.stringify(capabilities));

    // ---- synthetic RTSP camera (MediaMTX + ffmpeg pusher) -----------------
    log('Starting MediaMTX RTSP server on 127.0.0.1:8554 …');
    const rtspServer = spawn(
        path.join(MEDIAMTX_DIR, 'mediamtx.exe'),
        [],
        { windowsHide: true, cwd: MEDIAMTX_DIR }
    );
    rtspServer.on('error', (err) => log('MediaMTX error: ' + err.message));
    await new Promise((resolve) => setTimeout(resolve, 2000));
    if (rtspServer.exitCode !== null) {
        log('FATAL: MediaMTX exited early.');
        process.exit(1);
    }

    log('Pushing synthetic camera (testsrc2 + sine) to ' + RTSP_URL + ' …');
    const pusher = spawn(ffmpeg, [
        '-loglevel', 'error', '-re',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '60',
        '-c:a', 'aac', '-b:a', '96k',
        '-f', 'rtsp', '-rtsp_transport', 'tcp', RTSP_URL
    ], { windowsHide: true });

    let pusherErr = '';
    pusher.stderr.on('data', (chunk) => {
        pusherErr = (pusherErr + chunk.toString()).slice(-2000);
    });
    pusher.on('error', (err) => log('Pusher error: ' + err.message));
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (pusher.exitCode !== null) {
        log('FATAL: pusher exited early. ' + pusherErr.slice(-500));
        process.exit(1);
    }

    // ---- run all pipelines -------------------------------------------------
    const manager = new LiveStreamManager();
    manager.onMetrics = (presetId, snapshot) => {
        log(
            `[${presetId}] cpu=${snapshot.cpuPercent}% ram=${snapshot.ramMB}MB commit=${snapshot.commitMB}MB ` +
            `gpu=${snapshot.gpuPercent === null ? 'n/a' : snapshot.gpuPercent + '%'} ` +
            `vram=${snapshot.vramMB === null ? 'n/a' : snapshot.vramMB + 'MB'} ` +
            `shared=${snapshot.sharedMB === null ? 'n/a' : snapshot.sharedMB + 'MB'} ` +
            `fps=${snapshot.fps === null ? 'n/a' : snapshot.fps} ` +
            `bitrate=${snapshot.bitrateKbps === null ? 'n/a' : snapshot.bitrateKbps + 'kbps'} ` +
            `speed=${snapshot.speed === null ? 'n/a' : snapshot.speed + 'x'}`
        );
    };
    manager.onStatus = (message, isError) =>
        log('[status] ' + (isError ? 'ERROR: ' : '') + message);

    const skipped = [];
    const presetIds = PRESETS.filter((preset) => {
        if (preset.id === 'nvenc' && !capabilities.nvidiaSmi) {
            skipped.push('nvenc: NVIDIA tooling is unavailable');
            return false;
        }
        if (preset.id === 'gstreamer' && !capabilities.gstreamer) {
            skipped.push('gstreamer: GStreamer is unavailable');
            return false;
        }
        if (preset.id === 'mediamtx' && !capabilities.mediamtx) {
            skipped.push('mediamtx: MediaMTX is unavailable');
            return false;
        }
        return true;
    }).map((preset) => preset.id);

    skipped.forEach((reason) => log('SKIPPED ' + reason));

    const results = await manager.benchmark(
        RTSP_URL,
        presetIds,
        SECONDS_PER_PRESET,
        (index, total, presetId) => log(`Benchmark ${index + 1}/${total}: ${presetId}`)
    );

    // ---- report -------------------------------------------------------------
    log('');
    log('=== COMPARISON ===');
    const ranked = results
        .filter((r) => r.snapshot)
        .sort((a, b) => a.snapshot.cpuPercent - b.snapshot.cpuPercent);
    ranked.forEach((r, i) => {
        const s = r.snapshot;
        log(
            `${i + 1}. ${r.presetId}: CPU ${s.cpuPercent}% | RAM ${s.ramMB}MB | ` +
            `GPU ${s.gpuPercent === null ? 'n/a' : s.gpuPercent + '%'} | ` +
            `VRAM ${s.vramMB === null ? 'n/a' : s.vramMB + 'MB'} | ` +
            `FPS ${s.fps === null ? 'n/a' : s.fps} | ${s.bitrateKbps === null ? 'n/a' : s.bitrateKbps + 'kbps'}`
        );
    });
    results
        .filter((r) => r.error)
        .forEach((r) => log(`FAILED ${r.presetId}: ${r.error}`));
    log('=== TEST DONE ===');

    const failed = results.some((result) => result.error);
    await Promise.all([stopChild(pusher), stopChild(rtspServer)]);
    process.exitCode = failed ? 1 : 0;
})().catch((err) => {
    log('FATAL: ' + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
});

function stopChild(child) {
    return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
        }
        child.once('close', resolve);
        if (!child.kill()) {
            resolve();
        }
    });
}
