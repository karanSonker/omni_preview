# Omni Media Preview

Preview and play a broad set of image and video formats in VS Code.

VS Code's built-in media preview is Chromium-based and only handles a handful of
formats (MP4/WebM video, PNG/JPEG/GIF images). Supported files like **AVI, MKV,
MOV, WMV, FLV, SVG, TIFF, HEIC, PSD** can be opened with this extension's preview.

## How it works

| Format type | Strategy |
| --- | --- |
| Videos | Try native HTML5 playback first. If the codec is unsupported, the file is transcoded **locally in the browser** to H.264/MP4 with [ffmpeg.wasm](https://ffmpegwasm.netlify.app/) and played back from memory. |
| Images | Decoded in the webview: SVG renders natively, TIFF via UTIF.js, HEIC/HEIF via heic2any (libheif WASM), PSD via psd.js, PNM (PPM/PGM/PBM) via a built-in parser. |
| Saving conversions | Optional toolbar/context-menu commands convert files to MP4/WebM/PNG with **FFmpeg**. When no FFmpeg is present, a private build is downloaded into extension storage automatically. |

No external binaries are bundled and nothing is uploaded anywhere — all decoding
and transcoding happens locally.

## Supported formats

**Video:** `avi`, `mkv`, `mov`, `wmv`, `flv`, `3gp`, `ts`, `m2ts`, `m2v`, `mts`,
`mpg`, `mpeg`, `vob`, `asf`, `rmvb`, `rm`, `divx`

**Image:** `svg`, `tif`, `tiff`, `heic`, `heif`, `avif`, `psd`, `ppm`, `pgm`, `pbm`

Formats already supported by VS Code (mp4, webm, png, jpg, gif, bmp, webp, ico)
keep using the built-in preview.

This is a defined list of supported extensions, not a promise to decode every
media format or every codec. Video playback depends on browser support or
successful local transcoding; some image decoders and transcoding features
require an internet connection for their first CDN/WASM download.

## Commands

- **RTSP Viewer: Open Camera Viewer** — opens the localhost viewer page: enter
  your camera details, watch it live with camera control, or record it and
  compare the compute cost of every pipeline. This is the recommended entry
  point.
- **RTSP Preview: Open Camera Viewer (rtsp_preview)** — alias for the RTSP
  Viewer command; search for `rtsp_preview` in the Command Palette.
- **Open with Omni Media Preview** — open any file with this previewer
  (also available in the Explorer context menu).
- **Convert to MP4 (FFmpeg)** / **Convert to WebM (FFmpeg)** — save a
  converted copy next to the original.
- **Convert to PNG (FFmpeg)** — extract the first frame / render an image
  as PNG.
- **Open Live Stream Lab** — preview a live camera stream, drive the camera's
  view over ONVIF when supported, and compare the compute cost of different
  decode/encode pipelines. Live or fixed-length capture, with a compute report
  generated when you stop.
- **Install / Repair FFmpeg** — download (or re-download) the private FFmpeg
  build into extension storage.

## FFmpeg

No manual installation is required. The first time a feature needs FFmpeg
(converting a file, starting a Live Stream Lab pipeline) it is located in this
order:

1. the `omniMedia.ffmpegPath` setting,
2. a private copy previously downloaded into this extension's global storage,
3. an FFmpeg found on `PATH`.

If none is found you get a one-click offer to download a static build
(~40 MB on Windows), which is unpacked into extension storage — nothing is
written to the system `PATH`. The same download can be started at any time via
**Omni Media: Install / Repair FFmpeg**, or by clicking the FFmpeg badge in the
Live Stream Lab when it shows `FFmpeg ✗`.

## RTSP Viewer (start here)

Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>, type **RTSP Viewer** or
**rtsp_preview**, and a page opens in your browser at `127.0.0.1`. The page
walks you through it:

1. **Enter your camera details** — IP, username, password and stream path, or
   paste a ready-made `rtsp://` link into the last box.
2. **Press *Test connection*** — it reports what it found, for example
   `2560×1440 · HEVC · Main · 20 fps · audio pcm_alaw`.
3. **Pick a mode and press start** — *Live* to watch now, or *Record* to save a
   file and get a compute report when it finishes.

The connection is remembered between visits (host, port, user, path), so you
only type it once. Passwords in the separate password field or embedded in a
pasted RTSP URL are saved only when **remember password** is enabled. Otherwise
saved full URLs have their user information removed.

### Nothing has to be installed by hand

The header lists the tools and their state, and any missing one that can be
fetched automatically has an **Install** button right there — so a first-time
user never leaves the page or touches a terminal:

| Tool | Needed for | Installable from the page |
| --- | --- | --- |
| **FFmpeg** | every pipeline and file conversion | yes, offered automatically on first use |
| **MediaMTX** | the optional relay pipeline | yes |
| **GStreamer** | the optional alternative backend | no — install `gst-launch-1.0` yourself if wanted |
| **NVIDIA GPU** | NVENC pipeline and GPU readings | n/a (driver-dependent) |

Pipelines whose backend is not installed are shown as *"— not installed"* and
greyed out in the pipeline list, rather than failing only after you press start.

If the page is reloaded while a pipeline is running, it reconnects to that
session — including the camera controls — instead of appearing idle while the
pipeline still runs in the background.

| Mode | What it does |
| --- | --- |
| **Live** | Plays the feed, shows the compute cost as it runs, and reveals camera controls when the camera supports PTZ. |
| **Record** | Captures a video you can download, and produces the compute report. |

There is also **Compare all pipelines**, which records the same number of
seconds with every pipeline and lays the results out as a table: columns are
pipelines, rows are metrics.

The page is served from a local HTTP server bound to `127.0.0.1` only — nothing
leaves your machine. A real browser is used deliberately: it has working audio
and hardware video decoders, which VS Code's embedded Chromium does not.

## Comparison table

`Compare all pipelines` runs each pipeline for the same duration, records to a
file, probes the file, and reports:

| Row | Meaning |
| --- | --- |
| Result | ✓, or ✗ with the reason (e.g. an outdated NVENC driver) |
| CPU avg / peak (per core) % | Cost of that pipeline. >100% means several threads |
| GPU avg % | From `nvidia-smi`, where available |
| RAM avg MB | Working set of the pipeline process(es) |
| Output FPS | Frames written per second |
| Resolution | Actually probed from the produced file |
| Codec / metadata | Codec, profile and resolution class of the output |
| Encoder bitrate | Bitrate the encoder aimed for |
| File bitrate | Bits per second actually written |
| File size | Size of the capture for the same duration |
| Encode speed × | Below 1× means the pipeline cannot keep up with the camera |

Pipelines whose backend is not installed are marked "not installed" rather than
counted as failures, and a pipeline that dies before writing anything is
reported as failed with the reason — not as a suspiciously cheap success.

> Cameras take a few seconds before they start sending RTP. Very short
> comparison windows under-report file size and frame rate, so the default is
> 20 seconds per pipeline.

## Live Stream Lab (in-editor)

Opened from the camera button in the preview editor toolbar or the command
palette. Enter a camera URL (`rtsp://…` or `rtmp://…`), pick a pipeline and
press **Start** — the stream is pulled locally and re-served as HLS to the
panel, so the preview works with any camera.

### Two capture modes

| Mode | What it does |
| --- | --- |
| **Live** | Continuous preview. Compute is sampled every 2 s and shown while it runs. |
| **Record** | Captures a fixed-length file (default 60 s) to a location you choose. The same compute panel updates in parallel, and a report is generated when it stops. |

In both modes the **Live compute** gauges and the session timer update every
two seconds. Pressing **Stop** at any point ends the capture and produces the
report.

### Camera control (PTZ)

If the camera exposes an ONVIF PTZ service, a direction pad, zoom buttons and
any saved presets appear above the player. Controls are press-and-hold: the
camera moves while you hold a direction and stops on release, with a two-second
safety timeout so a lost mouse-up can never leave it panning.

Detection is automatic when you start a stream, or when you edit the URL.
Cameras without a PTZ service simply keep the pad hidden — streaming is
unaffected.

### Compute reports

When a session stops, a report is written next to the recording (or into the
extension's storage for live sessions) as Markdown and JSON:

- average and peak CPU (per core, and as a share of all cores)
- RAM and commit
- GPU utilisation and VRAM
- output frame rate, bitrate and encode speed
- the capture settings, plus notes on anything that affects the numbers
  (UDP transport, dropped audio, stream-copy semantics)

The panel shows the summary inline, and **Open file** opens the Markdown
version. JSON reports are meant for comparing runs.

The **TCP / UDP** selector chooses the RTP transport used to pull the stream.
TCP is the safe default (no packet loss), but some cameras stall badly when
asked for RTP-over-TCP interleaving and only deliver real-time data over UDP —
switch the selector when a stream crawls or produces no frames.

The **audio** checkbox controls whether the camera's audio track is carried.
Camera audio is always re-encoded to AAC (G.711/G.722 cannot be transmuxed into
MSE), but some VS Code builds report AAC as supported while having no working
audio decoder. That makes the *entire* MSE pipeline fail, so the first playback
error automatically restarts the stream without audio; untick the box up front
to skip that round trip.

Five pipelines can be toggled to compare the compute they take:

| # | Pipeline | Compute profile |
| --- | --- | --- |
| 1 | **Remux (stream copy)** | Near-zero CPU — only container repackaging, no re-encode |
| 2 | **Software H.264 (libx264)** | CPU encode (ultrafast/zerolatency) |
| 3 | **Software HEVC (libx265)** | Heaviest CPU load of the five |
| 4 | **NVIDIA NVENC (h264_nvenc)** | GPU encode — offloads the CPU (needs NVIDIA drivers) |
| 5 | **GStreamer pipeline** | Alternative backend via `gst-launch-1.0`, if installed |
| 6 | **MediaMTX relay** | Standalone streaming server that republishes the camera without re-encoding — the zero-encode counterpart to `copy` |

While a pipeline runs, the panel samples every 2 seconds:

- **CPU %** of the pipeline process (can exceed 100 on multi-core)
- **RAM** (working set) and **commit** size
- **GPU utilization %** and **VRAM** via `nvidia-smi` (when present)
- **Shared memory** usage (Linux `/dev/shm`; N/A on Windows)
- **FPS / bitrate / encode speed** from FFmpeg progress

Use **Benchmark all** to run every available pipeline for N seconds each and
rank them by CPU in the comparison table. Everything stays on your machine.

## Requirements

- VS Code 1.74 or newer.
- **Internet on first use** — the webview loads small decoder libraries
  (~32 MB for ffmpeg.wasm) from a CDN and caches them for the session.
- FFmpeg — downloaded automatically on first use (see [FFmpeg](#ffmpeg));
  no manual installation is needed.

## Known limitations

- In-browser transcoding loads the whole file into memory; files larger than
  ~500 MB are best converted with system FFmpeg.
- Some exotic codecs (e.g. RealMedia audio) may not convert even with FFmpeg.
- The CDN copies of the decoder libraries are the official published builds;
  if your environment is air-gapped, vendor them under `media/` and adjust
  the `<script>` tags in `media/editor.html`.
- NVENC requires a reasonably recent NVIDIA driver (FFmpeg 9 needs driver
  610 or newer; older FFmpeg versions need less). The Live Stream Lab
  surfaces the exact driver error if it's too old.

## Development

```bash
npm install        # install toolchain
npm run compile    # build
# press F5 in VS Code to launch an Extension Development Host
```

Try it: open any `.avi` / `.mkv` / `.svg` / `.tiff` / `.heic` file.

## Packaging & publishing

```bash
# 1. set your publisher ID in package.json ("publisher" field)
# 2. create the publisher once:
npx vsce create-publisher <publisher-id>
# 3. package
npm run package
# 4. publish
npx vsce publish --allow-missing-repository
```

Publishing is also automated via GitHub Actions (`.github/workflows/publish.yml`):
push a `v*` tag matching the `package.json` version and the workflow packages
and publishes the resulting VSIX.
Required secret: `VSCE_PAT` (a Personal Access Token from
https://dev.azure.com → your publisher → Personal Access Tokens).
