// Debug helper: inspects the exact stderr output of a live client and
// independently samples CPU with the same PowerShell method used by the
// extension, to validate the metric pipeline.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const FF = 'C:\\Users\\tools\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.1-full_build\\bin\\ffmpeg.exe';
const LOG = path.join(__dirname, 'debug-out.txt');
const WORK = path.join(__dirname, 'dbg');

function log(message) {
    fs.appendFileSync(LOG, String(message) + '\n');
}

function psCpu(pid) {
    return new Promise((resolve) => {
        const cmd = `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue) | ForEach-Object { [Math]::Round($_.CPU,4).ToString() + '|' + $_.WorkingSet64 + '|' + $_.PrivateMemorySize64 }`;
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true }, (err, out) => {
            resolve(err ? 'ERR ' + err.message : (out || '').trim());
        });
    });
}

(async () => {
    fs.writeFileSync(LOG, '');
    fs.mkdirSync(WORK, { recursive: true });

    const server = spawn(FF, [
        '-loglevel', 'debug', '-re',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '60',
        '-f', 'rtsp', '-rtsp_flags', 'listen', 'rtsp://127.0.0.1:8554/debug1'
    ], { windowsHide: true });
    let serverErr = '';
    server.stderr.on('data', (c) => {
        serverErr = (serverErr + c.toString()).slice(-8000);
    });
    await new Promise((r) => setTimeout(r, 3000));

    const client = spawn(FF, [
        '-hide_banner', '-loglevel', 'debug',
        '-rtsp_transport', 'tcp', '-fflags', 'nobuffer', '-flags', 'low_delay',
        '-i', 'rtsp://127.0.0.1:8554/debug1',
        '-c', 'copy',
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6',
        '-hls_flags', 'delete_segments+append_list+omit_endlist',
        path.join(WORK, 'index.m3u8')
    ], { windowsHide: true });

    let tail = '';
    client.stderr.on('data', (c) => {
        tail = (tail + c.toString()).slice(-12000);
    });

    for (let i = 1; i <= 3; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        log(`CPU sample ${i}: ${await psCpu(client.pid)} clientAlive=${client.exitCode === null}`);
    }
    await new Promise((r) => setTimeout(r, 1500));
    log(`client exitCode: ${client.exitCode}`);
    log(`server exitCode: ${server.exitCode}`);
    log('=== CLIENT STDERR TAIL ===');
    log(tail);
    log('=== SERVER STDERR TAIL ===');
    log(serverErr);
    log('=== END ===');

    try { client.kill(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
    process.exit(0);
})().catch((err) => {
    log('ERR ' + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
});
