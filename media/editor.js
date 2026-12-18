/* globals acquireVsCodeApi, UTIF, heic2any, PSD, FFmpegWASM */
(function () {
    'use strict';

    const vscode = acquireVsCodeApi();

    const IMAGE_EXT = new Set([
        'svg', 'tif', 'tiff', 'heic', 'heif', 'avif', 'psd', 'ppm', 'pgm', 'pbm'
    ]);

    const stage = document.getElementById('stage');
    const placeholder = document.getElementById('placeholder');
    const statusEl = document.getElementById('status');
    const filenameEl = document.getElementById('filename');
    const badgeEl = document.getElementById('badge');
    const progressWrap = document.getElementById('progress-wrap');
    const progressBar = document.getElementById('progress-bar');
    const progressText = document.getElementById('progress-text');

    let currentFile = null;
    let ffmpegInstance = null;
    let ffmpegLoading = null;
    let transcodeCancelled = false;

    // ---- messaging with the extension host ---------------------------------

    window.addEventListener('message', (event) => {
        const message = event.data;
        if (message && message.type === 'setFile') {
            void openFile(message);
        }
    });
    vscode.postMessage({ type: 'ready' });

    document.querySelectorAll('.convert-btn').forEach((button) => {
        button.addEventListener('click', () => {
            if (!currentFile) {
                return;
            }
            vscode.postMessage({ type: 'convert', format: button.dataset.format });
        });
    });

    const liveBtn = document.getElementById('live-btn');
    if (liveBtn) {
        liveBtn.addEventListener('click', () =>
            vscode.postMessage({ type: 'openLiveStream' })
        );
    }

    document.getElementById('cancel-btn').addEventListener('click', () => {
        transcodeCancelled = true;
        window.__omniProgressCb = null;
        hideProgress();
        setStatus('Conversion cancelled.');
        if (ffmpegInstance) {
            try {
                ffmpegInstance.terminate();
            } catch {
                // ignore
            }
            ffmpegInstance = null;
            ffmpegLoading = null;
        }
    });

    // ---- UI helpers --------------------------------------------------------

    function setStatus(text, isError) {
        statusEl.textContent = text || '';
        statusEl.classList.toggle('error', !!isError);
    }

    function clearStage() {
        stage.querySelectorAll('video').forEach((video) => {
            video.pause();
            video.removeAttribute('src');
            video.load();
        });
        stage.innerHTML = '';
        hideProgress();
        transcodeCancelled = false;
    }

    function showProgress() {
        progressWrap.classList.remove('hidden');
        progressBar.style.width = '0%';
        progressText.textContent = '0%';
    }

    function updateProgress(fraction) {
        const percent = Math.max(0, Math.min(100, Math.round((fraction || 0) * 100)));
        progressBar.style.width = percent + '%';
        progressText.textContent = percent + '%';
    }

    function hideProgress() {
        progressWrap.classList.add('hidden');
    }

    // ---- entry point -------------------------------------------------------

    async function openFile(data) {
        currentFile = data;
        filenameEl.textContent = data.name;
        badgeEl.textContent = data.ext.toUpperCase();
        setStatus('');
        clearStage();
        placeholder.remove();
        try {
            if (IMAGE_EXT.has(data.ext)) {
                await openImage(data);
            } else {
                await openVideo(data);
            }
        } catch (err) {
            setStatus(
                err && err.message ? err.message : String(err),
                true
            );
        }
    }

    // ---- images ------------------------------------------------------------

    function showImage(src, onError) {
        const img = document.createElement('img');
        img.className = 'media';
        img.alt = 'Preview';
        img.src = src;
        if (onError) {
            img.addEventListener('error', () => onError(img));
        }
        stage.appendChild(img);
    }

    async function openImage(data) {
        switch (data.ext) {
            case 'svg':
                setStatus('SVG preview');
                showImage(data.uri, () =>
                    setStatus('Could not render this SVG.', true)
                );
                break;

            case 'tif':
            case 'tiff':
                setStatus('Decoding TIFF…');
                showImage(await decodeTiff(data.uri));
                break;

            case 'heic':
            case 'heif':
                setStatus('Decoding HEIC/HEIF… (first use downloads a small WASM decoder)');
                showImage(await decodeHeic(data.uri));
                break;

            case 'psd':
                setStatus('Decoding PSD…');
                showImage(await decodePsd(data.uri));
                break;

            case 'ppm':
            case 'pgm':
            case 'pbm':
                setStatus('Decoding PNM…');
                showImage(await decodePnm(data.uri));
                break;

            default:
                // avif and anything else: rely on the browser
                setStatus('Native preview');
                showImage(data.uri, () =>
                    setStatus(
                        'This image format cannot be decoded here. Use "Save as PNG" (needs system FFmpeg).',
                        true
                    )
                );
        }
    }

    async function decodeTiff(uri) {
        if (!window.UTIF) {
            throw new Error('TIFF decoder failed to load from CDN (internet required for first use).');
        }
        const response = await fetch(uri);
        const buffer = await response.arrayBuffer();
        const ifds = UTIF.decode(buffer);
        if (!ifds || ifds.length === 0) {
            throw new Error('No images found in this TIFF file.');
        }
        const first = ifds[0];
        UTIF.decodeImage(buffer, first);
        const rgba = UTIF.toRGBA8(first);

        const canvas = document.createElement('canvas');
        canvas.width = first.width;
        canvas.height = first.height;
        const context = canvas.getContext('2d');
        const imageData = context.createImageData(first.width, first.height);
        imageData.data.set(rgba);
        context.putImageData(imageData, 0, 0);

        setStatus(`TIFF preview (page 1 of ${ifds.length})`);
        return canvas.toDataURL('image/png');
    }

    async function decodeHeic(uri) {
        if (!window.heic2any) {
            throw new Error('HEIC decoder failed to load from CDN (internet required for first use).');
        }
        const blob = await (await fetch(uri)).blob();
        const result = await heic2any({
            blob,
            toType: 'image/jpeg',
            quality: 0.9
        });
        const output = Array.isArray(result) ? result[0] : result;
        setStatus('HEIC/HEIF preview (converted to JPEG in memory)');
        return URL.createObjectURL(output);
    }

    async function decodePsd(uri) {
        if (!window.PSD) {
            throw new Error('PSD decoder failed to load from CDN (internet required for first use).');
        }
        const psd = await PSD.fromURL(uri);
        const png = psd.image.toPng();
        setStatus('PSD preview (composited, converted to PNG in memory)');
        return png.src;
    }

    async function decodePnm(uri) {
        const response = await fetch(uri);
        if (!response.ok) {
            throw new Error('Could not read file (HTTP ' + response.status + ').');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        let position = 0;

        const nextToken = () => {
            while (position < bytes.length) {
                let c = bytes[position++];
                if (c === 0x23) { // '#': comment until end of line
                    while (position < bytes.length && bytes[position++] !== 0x0a) { /* skip */ }
                    continue;
                }
                if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
                    continue;
                }
                let token = String.fromCharCode(c);
                while (position < bytes.length) {
                    c = bytes[position];
                    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x23) {
                        break;
                    }
                    token += String.fromCharCode(c);
                    position++;
                }
                return token;
            }
            throw new Error('Unexpected end of PNM file.');
        };
        const nextInt = () => parseInt(nextToken(), 10);

        const magic = nextToken();
        const width = nextInt();
        const height = nextInt();
        const isBinary = magic === 'P4' || magic === 'P5' || magic === 'P6';
        const maxValue = magic === 'P1' || magic === 'P4' ? 1 : nextInt();
        if (!(width > 0 && height > 0)) {
            throw new Error('Invalid PNM dimensions.');
        }

        // For binary variants, one whitespace char sits between the last
        // header token and the raster data.
        if (isBinary && position < bytes.length) {
            const c = bytes[position];
            if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
                position++;
            }
        }

        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        const imageData = context.createImageData(width, height);
        const pixels = imageData.data;
        const scale = maxValue > 255 ? 1 / 257 : 1;
        const total = width * height;

        if (magic === 'P5' || magic === 'P6') {
            const channels = magic === 'P6' ? 3 : 1;
            if (bytes.length - position < total * channels) {
                throw new Error('Truncated PNM raster data.');
            }
            for (let i = 0; i < total; i++) {
                const offset = i * 4;
                if (channels === 3) {
                    pixels[offset] = Math.round(bytes[position + i * 3] * scale);
                    pixels[offset + 1] = Math.round(bytes[position + i * 3 + 1] * scale);
                    pixels[offset + 2] = Math.round(bytes[position + i * 3 + 2] * scale);
                } else {
                    const gray = Math.round(bytes[position + i] * scale);
                    pixels[offset] = gray;
                    pixels[offset + 1] = gray;
                    pixels[offset + 2] = gray;
                }
                pixels[offset + 3] = 255;
            }
        } else if (magic === 'P1' || magic === 'P2' || magic === 'P3') {
            const channels = magic === 'P3' ? 3 : 1;
            const values = [];
            for (let i = 0; i < total * channels; i++) {
                values.push(nextInt());
            }
            for (let i = 0; i < total; i++) {
                const offset = i * 4;
                if (channels === 3) {
                    pixels[offset] = Math.round(values[i * 3] * scale);
                    pixels[offset + 1] = Math.round(values[i * 3 + 1] * scale);
                    pixels[offset + 2] = Math.round(values[i * 3 + 2] * scale);
                } else {
                    const gray = Math.round(values[i] * scale);
                    pixels[offset] = gray;
                    pixels[offset + 1] = gray;
                    pixels[offset + 2] = gray;
                }
                pixels[offset + 3] = 255;
            }
        } else if (magic === 'P4') {
            const rowBytes = Math.ceil(width / 8);
            if (bytes.length - position < rowBytes * height) {
                throw new Error('Truncated PNM raster data.');
            }
            for (let y = 0; y < height; y++) {
                for (let x = 0; x < width; x++) {
                    const byte = bytes[position + y * rowBytes + Math.floor(x / 8)];
                    const bit = (byte >> (7 - (x % 8))) & 1;
                    const value = bit === 1 ? 0 : 255; // PBM: 1 = black
                    const offset = (y * width + x) * 4;
                    pixels[offset] = value;
                    pixels[offset + 1] = value;
                    pixels[offset + 2] = value;
                    pixels[offset + 3] = 255;
                }
            }
        } else {
            throw new Error('Unsupported PNM variant: ' + magic);
        }

        context.putImageData(imageData, 0, 0);
        setStatus('PNM preview (' + magic + ', ' + width + '×' + height + ')');
        return canvas.toDataURL('image/png');
    }

    // ---- videos ------------------------------------------------------------

    async function openVideo(data) {
        const video = document.createElement('video');
        video.className = 'media';
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.src = data.uri;
        stage.appendChild(video);

        setStatus(
            'Trying native playback… if this codec is unsupported, the file will be converted in the browser automatically.'
        );

        let conversionStarted = false;
        video.addEventListener('error', () => {
            if (conversionStarted || transcodeCancelled) {
                return;
            }
            conversionStarted = true;
            video.removeAttribute('src');
            void transcodeAndPlay(video, data);
        });
        video.addEventListener('loadeddata', () =>
            setStatus('Playing natively — no conversion needed.')
        );
    }

    async function transcodeAndPlay(video, data) {
        transcodeCancelled = false;
        try {
            const ffmpeg = await loadFFmpeg();
            const inputName = 'input' + (data.ext ? '.' + data.ext : '');
            const outputName = 'output.mp4';

            setStatus('Reading file…');
            const response = await fetch(data.uri);
            if (!response.ok) {
                throw new Error('Could not read file (HTTP ' + response.status + ').');
            }
            const blob = await response.blob();
            if (transcodeCancelled) {
                return;
            }
            if (blob.size > 500 * 1024 * 1024) {
                setStatus('Large file (>500 MB): in-browser conversion may be slow. Consider installing system FFmpeg.', true);
            }
            await ffmpeg.writeFile(inputName, new Uint8Array(await blob.arrayBuffer()));
            if (transcodeCancelled) {
                return;
            }

            showProgress();
            setStatus('Converting to H.264 MP4 (locally, in the browser)…');
            window.__omniProgressCb = (fraction) => updateProgress(fraction);

            let code = await ffmpeg.exec([
                '-i', inputName,
                '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
                '-pix_fmt', 'yuv420p',
                '-c:a', 'aac', '-b:a', '128k',
                '-movflags', '+faststart',
                outputName
            ]);
            if (code !== 0) {
                // Fall back to FFmpeg's default encoder selection.
                code = await ffmpeg.exec(['-i', inputName, outputName]);
            }
            if (transcodeCancelled) {
                return;
            }
            if (code !== 0) {
                throw new Error('FFmpeg exited with code ' + code);
            }

            const output = await ffmpeg.readFile(outputName);
            if (transcodeCancelled) {
                return;
            }
            const outputBlob = new Blob([output], { type: 'video/mp4' });
            const url = URL.createObjectURL(outputBlob);
            video.src = url;
            video.addEventListener('error', () =>
                setStatus(
                    'Conversion succeeded, but the video still cannot play (unsupported codec inside the container).',
                    true
                ),
                { once: true }
            );
            video.addEventListener('loadeddata', () =>
                setStatus('Playing the converted copy (H.264/MP4, in memory). Use the toolbar to save a converted file to disk.'),
                { once: true }
            );

            hideProgress();
            window.__omniProgressCb = null;
            await ffmpeg.deleteFile(inputName);
            await ffmpeg.deleteFile(outputName);
        } catch (err) {
            hideProgress();
            window.__omniProgressCb = null;
            setStatus(
                'In-browser conversion failed: ' + (err && err.message ? err.message : String(err)) +
                ' — install FFmpeg on your system and use "Save as MP4/WebM" instead.',
                true
            );
        }
    }

    async function loadFFmpeg() {
        if (ffmpegInstance) {
            return ffmpegInstance;
        }
        if (ffmpegLoading) {
            return ffmpegLoading;
        }
        ffmpegLoading = (async () => {
            if (!window.FFmpegWASM) {
                throw new Error('ffmpeg.wasm failed to load from CDN (internet required for first use).');
            }
            const { FFmpeg, toBlobURL } = window.FFmpegWASM;
            const ffmpeg = new FFmpeg();
            ffmpeg.on('log', ({ message }) => console.log('[ffmpeg]', message));
            ffmpeg.on('progress', ({ progress }) => {
                if (window.__omniProgressCb) {
                    window.__omniProgressCb(progress);
                }
            });
            setStatus('Loading in-browser FFmpeg (~32 MB, one time)…');
            await ffmpeg.load({
                coreURL: await toBlobURL(
                    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js',
                    'text/javascript'
                ),
                wasmURL: await toBlobURL(
                    'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm',
                    'application/wasm'
                )
            });
            ffmpegInstance = ffmpeg;
            return ffmpeg;
        })();
        try {
            return await ffmpegLoading;
        } catch (err) {
            ffmpegLoading = null;
            throw err;
        }
    }
})();
