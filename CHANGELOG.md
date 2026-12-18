# Change Log

All notable changes to the "omni-media-preview" extension will be documented in this file.

## [Unreleased]

### Added

- **First-run guidance in the RTSP Viewer** — a short "How to use this" panel,
  a description of the selected pipeline, and the connection form is remembered
  between visits (`remember password` can be turned off).
- **Install buttons on the viewer page** for any missing tool that can be
  fetched automatically (FFmpeg, MediaMTX), so nothing has to be installed by
  hand or from a terminal. Unavailable pipelines are labelled and disabled.
- **Session reconnection** — reloading the viewer page while a pipeline is
  running reattaches to it, camera controls included.
- **RTSP Viewer** — a page served from `127.0.0.1` and opened in your browser
  via `Ctrl+Shift+P` → *RTSP Viewer*. Enter a camera IP/username/password/path
  or a full `rtsp://` link, then watch it live or record it.
- **Per-pipeline comparison table** — records the same duration with every
  pipeline (copy, libx264, libx265, NVENC, GStreamer, MediaMTX) and reports
  CPU, GPU, RAM, FPS, resolution, codec, bitrate and file size, with pipelines
  and metrics as columns and rows.
- **MediaMTX relay pipeline** (downloadable) alongside GStreamer, plus
  `omniMedia.installMediamtx`.
- **Automatic FFmpeg provisioning** — a private static build is downloaded into
  extension storage on first use, so FFmpeg no longer has to be installed by
  hand. Resolution order: `omniMedia.ffmpegPath` setting, private copy, `PATH`.
  New command **Omni Media: Install / Repair FFmpeg**, and the `FFmpeg ✗` badge
  in the Live Stream Lab is now clickable to install.
- **Camera control (PTZ)** in the Live Stream Lab — ONVIF pan/tilt/zoom with a
  direction pad, zoom buttons and presets, shown automatically when the camera
  exposes a PTZ service.
- **Capture modes** — the Live Stream Lab can either preview continuously
  (**Live**) or capture a fixed-length file (**Record**), with the compute
  gauges sampling in parallel in both modes.
- **Compute reports** — stopping a session writes a Markdown + JSON report
  covering average and peak CPU, RAM, commit, GPU, VRAM, frame rate, bitrate and
  encode speed, including notes on anything that affects the numbers.
- **TCP/UDP transport selector** for pulling the camera stream.
- **Audio toggle** for the Lab, plus automatic recovery when a session fails
  because the host cannot decode the camera's audio.
- `omniMedia.ffmpegPath` setting to point at a specific FFmpeg executable.

### Fixed

- The RTSP Viewer no longer persists credentials embedded in a pasted URL when
  **remember password** is disabled, including credentials from previously saved
  form state.
- The loopback RTSP Viewer server and its active stream are disposed when the
  extension deactivates.
- FFmpeg provisioning now selects the Linux build by architecture and verifies
  the extracted executable before recording it as installed.
- The live E2E harness is isolated to loopback TCP, skips unavailable optional
  pipelines, and returns a failing exit code when an available pipeline fails.
- A pipeline that died before writing anything was reported as a successful
  result, so a broken encoder (for example an outdated NVENC driver) appeared as
  a very cheap pipeline with a 0-byte file. It is now reported as failed, with
  the reason taken from the pipeline's own output.
- Metrics sampling could crash the extension host when a process exited between
  samples.
- The local HLS server sent CORS headers only on successful responses, so the
  browser rejected the first playlist poll (a 404) as a fatal CORS error.
- The Lab hardcoded RTP-over-TCP, which makes some cameras deliver media far
  slower than real time (or nothing at all). Transport is now selectable.
- The `copy` pipeline passed the camera's raw audio (e.g. G.711 A-law) through,
  which cannot be transmuxed into MSE and killed playback entirely. Audio is now
  re-encoded to AAC, or dropped.
- A pipeline that exited successfully (code 0) was reported as an error.
- Starting a live preview, comparison or recording while another capture was in
  flight silently killed it and left a 0-byte file behind. Every start is now
  refused with an explanation, and the viewer greys out the controls that would
  interrupt a capture until it finishes.
- The scratch directory cleanup could have removed a user's chosen output
  folder; it is now restricted to the extension's own temp directory.

## [0.0.1]

- Initial release
- Custom editor preview for unsupported video formats (AVI, MKV, MOV, WMV, FLV, 3GP, TS, MPEG, VOB, ASF, RMVB, RM, DIVX and more)
- In-browser transcoding to H.264/MP4 via ffmpeg.wasm when native playback fails
- Custom editor preview for unsupported image formats (SVG, TIFF, HEIC/HEIF, PSD, PPM/PGM/PBM, AVIF)
- Commands to convert media to MP4 / WebM / PNG with a system FFmpeg installation
- Live Stream Lab: preview camera streams (RTSP/RTMP) and compare compute (CPU/RAM/commit/GPU/VRAM/shared memory, FPS/bitrate/speed) across 5 pipelines: stream copy, libx264, libx265, h264_nvenc, GStreamer
- One-click benchmark that cycles all pipelines and ranks them by CPU
