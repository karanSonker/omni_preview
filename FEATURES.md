# Feature Inventory

This inventory describes the extension's implemented user-facing areas. Preflight covers selected pure logic and release checks; the optional live E2E exercises available pipelines on the current host. Neither proves compatibility with every media file, camera, codec, operating system, or GPU.

| Feature | Entry point | Coverage / constraints |
| --- | --- | --- |
| Custom media preview | `omniMedia.preview` custom editor | Video playback tries browser-native support, then optional ffmpeg.wasm transcoding. Images use browser decoders and the built-in PNM parser. Decoder assets may load from a CDN. |
| Media conversion | Explorer context menu and commands | FFmpeg converts to MP4, WebM, or PNG. A private executable can be downloaded on demand. |
| RTSP Viewer | `omniMedia.rtspViewer` and `omniMedia.rtsp_preview` | Browser UI served on loopback; supports stream probe, live view, recording, pipeline comparison, and optional camera PTZ. |
| Live Stream Lab | `omniMedia.openLiveStream` | In-editor HLS preview, live metrics, recording, reports, and pipeline benchmarking. |
| Pipeline backends | Live Stream Lab and RTSP Viewer | FFmpeg software/GPU pipelines, optional GStreamer, and optional MediaMTX relay. Availability depends on installed tools and platform support. |
| Compute reports | Stop recording/session and compare workflows | Markdown and JSON reports include sampled metrics and capture notes. Reports are local files. |
| Automated preflight | `npm run preflight` | Compiles TypeScript and runs fast Node.js smoke tests plus release checks for package metadata, VSIX exclusions, credential persistence, Viewer disposal, and FFmpeg architecture selection/verification. |
| Live pipeline E2E | `node test/live-e2e.js [seconds] [rtspUrl]` | Optional integration harness requiring FFmpeg, MediaMTX, and a compatible host. It skips unavailable optional backends and fails when an available pipeline fails; not part of ordinary preflight. |

See `README.md` for supported extensions, setup, and user workflows. See `TESTING.md` for live pipeline test prerequisites and notes.

## Release Follow-ups

These audit findings remain open unless marked complete. Release-harness checks run as part of `npm run preflight`.

- [x] Correct Linux FFmpeg download selection by architecture and verify the downloaded executable before recording it as installed. Linux runtime installation remains to be verified on x64 and ARM64 hosts.
- [x] Do not persist credentials embedded in a pasted RTSP URL when **Remember password** is disabled; legacy saved URLs are scrubbed when restored.
- [x] Stop and dispose the loopback RTSP Viewer server when the extension deactivates.
- [x] Repository URL intentionally omitted because this project has no public repository; package and publish commands explicitly allow the missing field.
- [x] Review and resolve development dependency advisories with scoped overrides for the VSCE toolchain; `npm audit` and `npm audit --omit=dev` both report zero vulnerabilities.
- [x] Extend `npm run preflight` with release-harness checks for package metadata, VSIX exclusions, credential persistence, Viewer lifecycle, and Linux architecture provisioning.
