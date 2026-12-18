# Testing the Live Stream Lab

End-to-end test harness for the live stream backend. It spins up a synthetic
RTSP camera and runs every pipeline preset against it, collecting the same
metrics the extension panel displays.

## Prerequisites

- FFmpeg on PATH (winget: `winget install Gyan.FFmpeg`).
- MediaMTX already extracted at `test/mediamtx/` (used as the RTSP server;
  FFmpeg 6+ removed its own RTSP server mode, so `-rtsp_flags listen` no
  longer works).

## Run

```powershell
$env:FFMPEG_DIR = 'C:\path\to\ffmpeg-full-build'   # if ffmpeg is not on PATH
node test/live-e2e.js 10                             # 10 seconds per pipeline
```

Results are written to `test/live-e2e-results.txt` as the run progresses.
The bundled test MediaMTX is added to PATH automatically. NVIDIA NVENC and
GStreamer are skipped when their required tooling is unavailable; failures in
available pipelines cause a nonzero exit.

The harness mocks the `vscode` module (`test/mock-vscode.js`) so the
extension-host code can run in plain Node.js. Pipelines requiring unavailable
hardware or optional tools are reported as skipped; a failure in an available
pipeline makes the command exit nonzero. Its synthetic RTSP server is loopback
only and uses TCP transport.

## Notes learned while testing

- FFmpeg 9.0.1 (Gyan full build) + MediaMTX v1.21.0 is a reliable synthetic
  source: `testsrc2` pushed over RTSP/TCP to `rtsp://127.0.0.1:8554/stream1`.
- `-progress pipe:1` output is avio-buffered and never flushes; encoder stats
  (fps/speed) are parsed from stderr instead, which requires loglevel `info`
  or higher.
- HLS output always reports `bitrate=N/A`, so the lab computes output bitrate
  from `.ts` segment file growth.
- NVENC needs NVIDIA driver 610+ with FFmpeg 9; older drivers fail with
  "Driver does not support the required nvenc API version".
- Some real cameras stall on RTP-over-TCP interleaving (media arrives ~13×
  slower than real time) while delivering real-time data over UDP. Both
  `LiveStreamManager.start()` and `benchmark()` take a `transport` argument
  (`'tcp' | 'udp'`) for this.
- Camera audio (e.g. G.711 A-law) cannot be transmuxed into MSE, so it is
  always re-encoded to AAC; `-c copy -c:a aac` keeps the video untouched.
- VS Code's Chromium can report `MediaSource.isTypeSupported('audio/mp4;
  codecs="mp4a.40.2"') === true` while having no working audio decoder. The
  failure surfaces as `DECODER_ERROR_NOT_SUPPORTED: audio decoder
  initialization failed` followed by `mediaSourceRequiresReset`, and it takes
  the whole pipeline down — video included. Passing `-an` fixes it, which is
  what the panel's audio toggle and automatic fallback do.
- HEVC in MSE *does* work in VS Code's browser (verified at 2560x1440), so the
  `copy` preset is a viable zero-CPU preview path for HEVC cameras.
- ONVIF endpoints only answer **POST** with a SOAP body — a `GET` on
  `/onvif/device_service` returns 404 even on cameras that fully support ONVIF.
  Do not conclude "no PTZ" from a GET.
- `ContinuousMove` + `Stop` can return HTTP 200 with a SOAP `Fault` inside the
  body, so the client checks the body for faults as well as the status code.
- Some devices accept PTZ commands and move correctly while reporting a static
  `GetStatus` position. Verify movement visually, not from `GetStatus` alone.
- Reading a process's CPU/RAM spawns PowerShell on Windows (~0.2–0.5 s, more
  under load), so compute sampling can lag on a busy machine. Benchmark windows
  shorter than ~8 s may collect too few samples; the benchmark now reports that
  explicitly instead of silently omitting the pipeline.

## Last verified results (real camera: 2560x1440 HEVC 20 fps, UDP, 12 s per pipeline)

| Pipeline | CPU (per core) | RAM | FPS out | Zero-CPU candidate |
| --- | --- | --- | --- | --- |
| Remux (`copy`) | ~2% | 21 MB | 16 | ✅ plays at full 1440p |
| libx264 | ~224% | 94 MB | 16 | |
| libx265 | ~283% | 309 MB | 7 | |
| h264_nvenc | — | — | — | driver 566 < required 610 |
| GStreamer | — | — | — | not installed (expected) |

On a 1440p HEVC camera the decode dominates: the software-encode presets must
software-decode before they can re-encode. Prefer `copy` for capture.

### Camera used for the PTZ checks

A CP Plus unit behind a Happytimesoft MiniRTSP/ONVIF server:

- RTSP on `:5543`, ONVIF on `:8000` (`/onvif/device_service`, `/onvif/ptz_service`)
- PTZ works: `ContinuousMove` and `Stop` are accepted with no SOAP fault, and
  a 5 s full-speed pan visibly swings the view
- `GetStatus` always reports `pan=0 tilt=0 zoom=0`, so position feedback from
  this device is not trustworthy
- No presets are defined (`GetPresets` returns an empty list)

## Last verified results (synthetic 720p30 camera, 8–10 s per pipeline)

| Pipeline | CPU | RAM | GPU | FPS | Bitrate |
| --- | --- | --- | --- | --- | --- |
| Remux (copy) | ~4% | 24 MB | 19% | 24 | 9.5 Mbps |
| libx264 | ~73% | 51 MB | 3% | 38 | 7.0 Mbps |
| libx265 | ~345% | 213 MB | 20% | 29 | 4.0 Mbps |
| h264_nvenc | — | — | — | — | failed: driver too old (needs 610+) |
| GStreamer | — | — | — | — | not installed (expected) |
