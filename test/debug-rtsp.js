// Diagnostic: does ffmpeg's own RTSP server (listen mode) accept clients?
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const FF = 'C:\\Users\\tools\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-9.0.1-full_build\\bin\\ffmpeg.exe';
const FFPROBE = FF.replace('ffmpeg.exe', 'ffprobe.exe');
const LOG = path.join(__dirname, 'debug-rtsp.txt');

function log(m) { fs.appendFileSync(LOG, String(m) + '\n'); }
function execOut(cmd, args) {
    return new Promise((res) => execFile(cmd, args, { windowsHide: true, timeout: 8000 }, (e, o, er) => res((o || '') + (er || '') + (e ? ' ERR:' + e.message : ''))));
}

(async () => {
    fs.writeFileSync(LOG, '');
    const server = spawn(FF, [
        '-loglevel', 'debug', '-re',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '60',
        '-f', 'rtsp', '-rtsp_flags', 'listen', 'rtsp://127.0.0.1:8554/diag1'
    ], { windowsHide: true });
    let serverErr = '';
    server.stderr.on('data', (c) => { serverErr = (serverErr + c.toString()).slice(-4000); });

    await new Promise((r) => setTimeout(r, 3000));
    log('=== NETSTAT (port 8554) ===');
    log(await execOut('netstat.exe', ['-an']).then((o) => o.split(/\r?\n/).filter((l) => l.includes(':8554')).join('\n')));

    log('=== FFPROBE CLIENT ===');
    const probe = spawn(FFPROBE, ['-loglevel', 'debug', '-rtsp_transport', 'tcp', '-i', 'rtsp://127.0.0.1:8554/diag1', '-show_streams', '-of', 'csv'], { windowsHide: true });
    let probeErr = '';
    probe.stderr.on('data', (c) => { probeErr = (probeErr + c.toString()).slice(-4000); });
    await new Promise((r) => setTimeout(r, 7000));
    log('probe exitCode: ' + probe.exitCode);
    log(probeErr);
    log('=== SERVER TAIL ===');
    log(serverErr);
    log('=== END ===');
    try { probe.kill(); } catch { /* ignore */ }
    try { server.kill(); } catch { /* ignore */ }
    process.exit(0);
})().catch((e) => { log('ERR ' + (e && e.stack || e)); process.exit(1); });
