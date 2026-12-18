/* RTSP Viewer page. Talks to the extension's localhost server. */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);
    let pipelines = [];
    let hls = null;
    let metricsTimer = null;
    let recordTimer = null;
    let compareTimer = null;
    let ptzActive = false;
    let ptzSafety = null;
    let pendingCancel = null;
    let busy = false;
    let controlsLocked = false;

    // ---- helpers -----------------------------------------------------------

    async function api(path, body) {
        const isPost = arguments.length > 1;
        const options = isPost
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body === undefined ? {} : body)
            }
            : { method: 'GET' };
        const response = await fetch(path, options);
        const text = await response.text();
        let payload = null;
        try {
            payload = text ? JSON.parse(text) : null;
        } catch {
            payload = { error: text };
        }
        if (!response.ok) {
            throw new Error((payload && payload.error) || `HTTP ${response.status}`);
        }
        return payload;
    }

    /** Endpoints that act but carry no payload still have to POST. */
    const send = (path) => api(path, {});

    function status(message, isError) {
        $('status').textContent = message;
        $('status').style.color = isError ? 'var(--bad)' : 'var(--muted)';
    }

    function num(value, digits) {
        if (value === null || value === undefined || Number.isNaN(value)) {
            return '—';
        }
        const d = digits === undefined ? 1 : digits;
        return Number(value).toFixed(d).replace(/\.0+$/, '');
    }

    function formatBytes(bytes) {
        if (!bytes) {
            return '—';
        }
        const units = ['B', 'KB', 'MB', 'GB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) {
            value /= 1024;
            unit++;
        }
        return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
    }

    /** Builds an RTSP URL from the individual fields, encoding credentials. */
    function cameraUrl() {
        const full = $('fullUrl').value.trim();
        if (full) {
            return full;
        }
        const host = $('host').value.trim();
        if (!host) {
            return '';
        }
        const port = $('port').value.trim();
        const user = $('user').value.trim();
        const pass = $('pass').value;
        let pathPart = $('path').value.trim() || '/';
        if (!pathPart.startsWith('/')) {
            pathPart = '/' + pathPart;
        }
        const credentials = user
            ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@`
            : '';
        return `rtsp://${credentials}${host}${port ? ':' + port : ''}${pathPart}`;
    }

    function requireUrl() {
        const url = cameraUrl();
        if (!url) {
            status('Enter a camera IP or a full RTSP link first.', true);
            $('host').focus();
            return null;
        }
        return url;
    }

    const FORM_KEY = 'omniMediaViewer.form.v1';

    function saveForm() {
        try {
            const data = {};
            ['host', 'port', 'user', 'path', 'fullUrl', 'transport'].forEach((id) => {
                data[id] = $(id).value;
            });
            data.audio = $('audio').checked;
            data.rememberPass = $('rememberPass').checked;
            data.pass = data.rememberPass ? $('pass').value : '';
            localStorage.setItem(
                FORM_KEY,
                JSON.stringify(omniMediaViewerStorage.normalizeSavedForm(data))
            );
        } catch {
            // storage is a convenience only
        }
    }

    function restoreForm() {
        try {
            const raw = localStorage.getItem(FORM_KEY);
            if (!raw) {
                return;
            }
            const data = omniMediaViewerStorage.normalizeSavedForm(JSON.parse(raw));
            const normalized = JSON.stringify(data);
            if (normalized !== raw) {
                localStorage.setItem(FORM_KEY, normalized);
            }
            ['host', 'port', 'user', 'path', 'fullUrl', 'transport'].forEach((id) => {
                if (data[id]) {
                    $(id).value = data[id];
                }
            });
            if (typeof data.audio === 'boolean') {
                $('audio').checked = data.audio;
            }
            if (typeof data.rememberPass === 'boolean') {
                $('rememberPass').checked = data.rememberPass;
            }
            if (data.pass) {
                $('pass').value = data.pass;
            }
        } catch {
            // ignore malformed state
        }
    }

    function transport() {
        return $('transport').value;
    }

    function audio() {
        return $('audio').checked;
    }

    function mode() {
        const checked = document.querySelector('input[name="mode"]:checked');
        return checked ? checked.value : 'live';
    }

    function selectedPreset() {
        return $('preset').value;
    }

    // ---- boot --------------------------------------------------------------

    async function boot() {
        document.querySelectorAll('input[name="mode"]').forEach((radio) => {
            radio.addEventListener('change', applyMode);
        });
        applyMode();
        $('testBtn').addEventListener('click', testConnection);
        $('startBtn').addEventListener('click', start);
        $('stopBtn').addEventListener('click', stop);
        $('compareBtn').addEventListener('click', startCompare);
        $('preset').addEventListener('change', renderPresetDetail);
        $('fullUrl').addEventListener('change', () => {
            if ($('fullUrl').value.trim()) {
                probePtz();
            }
        });

        wirePtz();
        restoreForm();
        // Remember the connection so a returning user never retypes it.
        ['host', 'port', 'user', 'pass', 'path', 'fullUrl', 'transport', 'audio', 'rememberPass']
            .forEach((id) => $(id).addEventListener('change', saveForm));

        try {
            const caps = await api('/api/capabilities');
            pipelines = caps.pipelines || [];
            renderCapabilities(caps);
            renderPresetOptions();
            $('compareSeconds').value = caps.compareSeconds || 20;
            $('seconds').value = caps.defaultRecordSeconds || 60;
        } catch (err) {
            status('Could not load capabilities: ' + err.message, true);
        }

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                ptzStop();
            }
        });

        // A remembered camera can offer its controls before anything is started.
        if ($('host').value.trim() && $('pass').value) {
            void probePtz();
        }

        await adoptRunningSession();
    }

    /**
     * A page reload leaves the pipeline running on the extension side, so the
     * page picks the session back up instead of showing an idle state.
     */
    async function adoptRunningSession() {
        try {
            const metrics = await api('/api/metrics');
            if (!metrics.active) {
                return;
            }
            if (metrics.mode === 'live' && metrics.playbackUrl) {
                $('state').textContent = 'live';
                playerStatusForResume(metrics);
                attachHls(metrics.playbackUrl);
                startMetricsPolling();
                // Bring the camera controls back too.
                void probePtz();
                status('Reconnected to the live stream that was already running.');
                return;
            }
            if (metrics.mode === 'recording') {
                $('state').textContent = 'recording';
                startRecordPolling();
                startMetricsPolling();
                status('Reconnected to the recording that was already running.');
                return;
            }
            // A comparison in progress.
            const compareState = await api('/api/compare/status');
            if (compareState.running) {
                startComparePolling();
                status('Reconnected to the running comparison.');
            }
        } catch {
            // no session to adopt
        }
    }

    function playerStatusForResume(metrics) {
        const preset = pipelines.find((p) => p.id === metrics.presetId);
        $('playerHint').textContent = preset ? preset.label : metrics.presetId || '';
    }

    function renderCapabilities(caps) {
        const el = $('caps');
        const tools = [
            { key: 'ffmpeg', label: 'FFmpeg', installed: !!caps.ffmpeg, canInstall: true, note: 'Required by every pipeline and by file conversion.' },
            { key: 'mediamtx', label: 'MediaMTX', installed: !!caps.mediamtx, canInstall: true, note: 'Optional: adds the zero-re-encode relay pipeline.' },
            { key: 'gstreamer', label: 'GStreamer', installed: !!caps.gstreamer, canInstall: false, note: 'Optional alternative backend. Install gst-launch-1.0 yourself if you want it.' },
            { key: 'nvidia', label: 'NVIDIA GPU', installed: !!caps.nvidiaSmi, canInstall: false, note: 'Provides GPU readings and the NVENC pipeline.' }
        ];

        el.innerHTML = '';
        tools.forEach((tool, index) => {
            if (index > 0) {
                el.appendChild(document.createTextNode('   '));
            }
            const label = document.createElement('span');
            label.className = tool.installed ? 'ok' : 'missing';
            label.textContent = tool.label + (tool.installed ? ' ✓' : ' ✗');
            label.title = tool.note;
            el.appendChild(label);

            if (!tool.installed && tool.canInstall) {
                const button = document.createElement('button');
                button.textContent = 'Install';
                button.title = `Download ${tool.label} into this extension's storage automatically.`;
                button.addEventListener('click', () => installTool(tool.key, tool.label, button));
                el.appendChild(button);
            }
        });

        if (!caps.ffmpeg) {
            status('FFmpeg is required before a camera can be opened — press Install next to it.', true);
        }
    }

    /** Downloads a missing optional tool so the user never leaves the page. */
    async function installTool(key, label, button) {
        const original = button.textContent;
        button.disabled = true;
        button.textContent = 'installing…';
        status(`Downloading ${label}… this can take up to a minute.`);
        try {
            const result = await api('/api/install', { tool: key });
            if (!result.ok) {
                status(`${label} could not be installed automatically.`, true);
                button.disabled = false;
                button.textContent = original;
                return;
            }
            status(`${label} installed.`);
            const caps = await api('/api/capabilities');
            pipelines = caps.pipelines || [];
            renderCapabilities(caps);
            renderPresetOptions();
        } catch (err) {
            status(`${label} install failed: ${err.message}`, true);
            button.disabled = false;
            button.textContent = original;
        }
    }

    function renderPresetOptions() {
        const select = $('preset');
        const previous = select.value;
        select.innerHTML = '';
        pipelines.forEach((preset) => {
            const option = document.createElement('option');
            option.value = preset.id;
            const unavailable = preset.available === false;
            option.textContent = unavailable ? `${preset.label} — not installed` : preset.label;
            option.disabled = unavailable;
            select.appendChild(option);
        });

        const usable = pipelines.filter((p) => p.available !== false);
        if (previous && usable.some((p) => p.id === previous)) {
            select.value = previous;
        } else if (usable.length) {
            // Default to the cheapest sensible pipeline.
            const preferred = usable.find((p) => p.id === 'copy') ?? usable[0];
            select.value = preferred.id;
        }
        renderPresetDetail();
    }

    /** Explains what the selected pipeline actually does. */
    function renderPresetDetail() {
        const preset = pipelines.find((p) => p.id === selectedPreset());
        $('presetDetail').textContent = preset ? preset.detail : '';
    }

    function applyMode() {
        const recording = mode() === 'record';
        $('startBtn').textContent = recording ? 'Start recording' : 'Start live';
        $('secondsWrap').classList.toggle('hidden', !recording);
        $('compareSecondsWrap').classList.toggle('hidden', !recording);
        $('playerHint').textContent = recording
            ? 'hidden during recording so the measurement is not skewed by a second decoder'
            : '';
    }

    // ---- connect -----------------------------------------------------------

    async function testConnection() {
        const url = requireUrl();
        if (!url) {
            return;
        }
        $('testBtn').disabled = true;
        $('specs').textContent = 'probing…';
        status('Probing the camera…');
        try {
            const specs = await api('/api/probe', { url, transport: transport() });
            if (!specs || !specs.video) {
                throw new Error(
                    'No video stream was found. Check the camera URL, stream path, and username/password.'
                );
            }
            $('specs').textContent = describeSpecs(specs);
            status('Camera reachable.');
            $('overlay').textContent = 'Camera reachable. Press Start to view.';
        } catch (err) {
            $('specs').textContent = '';
            status('Probe failed: ' + err.message, true);
        } finally {
            $('testBtn').disabled = false;
        }
        probePtz();
    }

    function describeSpecs(specs) {
        if (!specs || !specs.video) {
            return 'no video track found';
        }
        const v = specs.video;
        const bits = [`${v.width}×${v.height}`, v.codec.toUpperCase()];
        if (v.profile) {
            bits.push(v.profile);
        }
        if (v.fps) {
            bits.push(v.fps + ' fps');
        }
        if (specs.audio) {
            bits.push(`audio ${specs.audio.codec}`);
        }
        if (specs.bitrateKbps) {
            bits.push(specs.bitrateKbps + ' kb/s');
        }
        return bits.join(' · ');
    }

    // ---- live / record -----------------------------------------------------

    async function start() {
        const url = requireUrl();
        if (!url || busy) {
            return;
        }
        busy = true;
        $('startBtn').disabled = true;
        try {
            if (mode() === 'record') {
                await api('/api/record/start', {
                    url,
                    presetId: selectedPreset(),
                    transport: transport(),
                    audio: audio(),
                    seconds: Number($('seconds').value) || 60
                });
                status('Recording…');
                $('resultCard').classList.add('hidden');
                startRecordPolling();
            } else {
                const result = await api('/api/live/start', {
                    url,
                    presetId: selectedPreset(),
                    transport: transport(),
                    audio: audio()
                });
                attachHls(result.url);
                status('Live.');
                startMetricsPolling();
                probePtz();
            }
        } catch (err) {
            status('Could not start: ' + err.message, true);
            $('overlay').textContent = 'Could not start the pipeline.';
        } finally {
            busy = false;
            // A capture kicks in asynchronously and owns the buttons until it ends.
            if (!controlsLocked) {
                $('startBtn').disabled = false;
            }
        }
    }

    async function stop() {
        if (mode() === 'record') {
            await send('/api/record/stop');
        } else {
            await send('/api/live/stop');
        }
        stopPlayer();
        stopMetricsPolling();
        stopRecordPolling();
        setControlsBusy(false);
        $('state').textContent = 'idle';
        status('Stopped.');
        $('overlay').textContent = 'Stopped.';
        $('overlay').classList.remove('hidden');
        $('progress').classList.add('hidden');
    }

    // ---- playback ----------------------------------------------------------

    function attachHls(url) {
        stopPlayer();
        $('overlay').classList.remove('hidden');
        $('overlay').textContent = 'Connecting…';
        $('progress').classList.add('hidden');
        $('playerHint').textContent = url;

        if (!(window.Hls && window.Hls.isSupported())) {
            if ($('video').canPlayType('application/vnd.apple.mpegurl')) {
                $('video').src = url;
                $('video').play().catch(() => { /* controls remain */ });
            } else {
                status('This browser cannot play HLS.', true);
            }
            return;
        }

        let attempts = 0;
        let cancelled = false;
        $('video').addEventListener('playing', () => {
            $('overlay').classList.add('hidden');
        }, { once: true });

        const build = () => {
            if (cancelled) {
                return;
            }
            hls = new Hls({
                liveDurationInfinity: true,
                maxBufferLength: 12,
                manifestLoadingMaxRetry: 12,
                manifestLoadingRetryDelay: 600,
                levelLoadingMaxRetry: 12,
                fragLoadingMaxRetry: 12
            });

            hls.on(Hls.Events.MANIFEST_PARSED, () => {
                const video = $('video');
                video.play().catch(() => {
                    // Autoplay can be refused; the controls still work.
                    status('Press play in the player to start the video.');
                });
            });

            hls.on(Hls.Events.ERROR, (_event, data) => {
                if (!data.fatal) {
                    return;
                }
                // Resume instead of tearing down for the recoverable cases.
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                    hls.startLoad();
                    return;
                }
                if (
                    data.type === Hls.ErrorTypes.MEDIA_ERROR &&
                    data.details !== Hls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET
                ) {
                    hls.recoverMediaError();
                    return;
                }
                if (attempts < 3) {
                    attempts += 1;
                    $('overlay').textContent = `Reconnecting (${attempts}/3)…`;
                    try {
                        hls.destroy();
                    } catch {
                        // ignore
                    }
                    setTimeout(build, 1500);
                    return;
                }
                status('Playback failed: ' + data.details, true);
                $('overlay').textContent =
                    'Cannot decode this stream here (' + data.details + '). ' +
                    'Try another pipeline, or untick "include audio".';
            });

            hls.loadSource(url);
            hls.attachMedia($('video'));
        };

        // FFmpeg writes the playlist before the first segment is complete, so
        // attach only once a real segment exists.
        waitForSegments(url, 30000).then((ready) => {
            if (cancelled) {
                return;
            }
            if (!ready) {
                $('overlay').textContent = 'No segments arrived — is the pipeline still running?';
                return;
            }
            build();
        });

        // Remember how to cancel a pending wait when the stream is replaced.
        pendingCancel = () => {
            cancelled = true;
        };
    }

    async function waitForSegments(url, timeoutMs) {        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            try {
                const response = await fetch(url + '?t=' + Date.now(), { cache: 'no-store' });
                const text = await response.text();
                if (/\.ts\s*$/m.test(text)) {
                    return true;
                }
            } catch {
                // not ready yet
            }
            $('overlay').textContent = 'Waiting for the first segment…';
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return false;
    }

    function stopPlayer() {
        if (pendingCancel) {
            pendingCancel();
            pendingCancel = null;
        }
        if (hls) {
            hls.destroy();
            hls = null;
        }
        const video = $('video');
        video.pause();
        video.removeAttribute('src');
        video.load();
    }

    // ---- metrics -----------------------------------------------------------

    function startMetricsPolling() {
        stopMetricsPolling();
        pollMetrics();
        metricsTimer = setInterval(pollMetrics, 2000);
    }

    function stopMetricsPolling() {
        if (metricsTimer) {
            clearInterval(metricsTimer);
            metricsTimer = null;
        }
    }

    async function pollMetrics() {
        try {
            const data = await api('/api/metrics');
            renderMetrics(data);
        } catch {
            // transient
        }
    }

    function renderMetrics(data) {
        const s = data.snapshot;
        const cores = navigator.hardwareConcurrency || 1;
        if (!s) {
            ['mCpu', 'mCpuAll', 'mGpu', 'mVram', 'mRam', 'mCommit', 'mFps', 'mBitrate', 'mSpeed']
                .forEach((id) => ($(id).textContent = '—'));
            return;
        }
        $('mCpu').textContent = num(s.cpuPercent);
        $('mCpuAll').textContent = num(s.cpuPercent / cores, 2);
        $('mGpu').textContent = s.gpuPercent === null ? 'N/A' : num(s.gpuPercent, 0);
        $('mVram').textContent = s.vramMB === null ? 'N/A' : num(s.vramMB, 0);
        $('mRam').textContent = num(s.ramMB);
        $('mCommit').textContent = num(s.commitMB);
        $('mFps').textContent = s.fps === null ? '—' : num(s.fps);
        $('mBitrate').textContent = s.bitrateKbps === null ? '—' : num(s.bitrateKbps, 0);
        $('mSpeed').textContent = s.speed === null ? '—' : num(s.speed, 2);
        $('computeHint').textContent =
            `sampled every 2 s · ${data.mode || 'live'} · ${num(data.elapsedSec, 0)}s elapsed`;
    }

    // ---- recording ---------------------------------------------------------

    /**
     * Greys out the controls that would interrupt a capture in flight, so the
     * button that would destroy a recording is not clickable in the first place.
     */
    function setControlsBusy(locked, why) {
        controlsLocked = locked;
        $('startBtn').disabled = locked;
        $('compareBtn').disabled = locked;
        document.querySelectorAll('input[name="mode"]').forEach((radio) => {
            radio.disabled = locked;
        });
        if (locked && why) {
            $('state').textContent = why;
        }
    }

    function startRecordPolling() {
        stopRecordPolling();
        $('progress').classList.remove('hidden');
        setControlsBusy(true, 'recording');
        pollRecord();
        recordTimer = setInterval(pollRecord, 500);
    }

    function stopRecordPolling() {
        if (recordTimer) {
            clearInterval(recordTimer);
            recordTimer = null;
        }
    }

    async function pollRecord() {
        try {
            const data = await api('/api/record/status');
            if (data.running) {
                startMetricsPolling();
                const fraction = Math.min(1, data.elapsedSec / Math.max(1, data.seconds));
                $('progressFill').style.width = (fraction * 100).toFixed(1) + '%';
                $('progressText').textContent =
                    `${Math.max(0, Math.ceil(data.seconds - data.elapsedSec))}s left`;
                $('state').textContent = `recording ${num(data.elapsedSec, 0)}s / ${data.seconds}s`;
                return;
            }
            stopMetricsPolling();
            stopRecordPolling();
            $('progress').classList.add('hidden');
            $('state').textContent = 'idle';
            setControlsBusy(false);
            if (data.error) {
                status('Recording failed: ' + data.error, true);
                return;
            }
            if (data.report) {
                renderReport(data.report, data.fileSize);
                status('Recording finished.');
                $('overlay').textContent = 'Recording finished.';
            }
        } catch {
            // transient
        }
    }

    function renderReport(report, fileSize) {
        $('resultCard').classList.remove('hidden');
        $('resultHint').textContent = `${report.presetLabel} · ${num(report.durationSec, 1)}s`;

        const rows = [
            ['Pipeline', report.presetLabel],
            ['Mode', report.mode],
            ['Duration', num(report.durationSec, 1) + ' s'],
            ['File size', formatBytes(fileSize || report.outputBytes)],
            ['CPU average (per core)', num(report.cpuPercent.avg) + ' %'],
            ['CPU peak', num(report.cpuPercent.peak) + ' %'],
            ['GPU average', report.gpuPercent.avg === null ? 'n/a' : num(report.gpuPercent.avg, 0) + ' %'],
            ['RAM average', num(report.ramMB.avg) + ' MB'],
            ['Output FPS', num(report.fps.avg)],
            ['Bitrate', num(report.bitrateKbps.avg, 0) + ' kb/s'],
            ['Encode speed', num(report.speed.avg, 2) + ' ×']
        ];
        if (report.notes && report.notes.length) {
            rows.push(['Notes', report.notes.join(' · ')]);
        }

        $('resultBody').innerHTML = rows
            .map(
                ([label, value]) =>
                    `<div class="result-row"><span>${escapeHtml(label)}</span>` +
                    `<span>${escapeHtml(String(value))}</span></div>`
            )
            .join('');

        $('downloadVideo').classList.remove('hidden');
        $('downloadMd').classList.remove('hidden');
        $('downloadJson').classList.remove('hidden');
        $('downloadVideo').textContent = `Download video (${formatBytes(fileSize || report.outputBytes)})`;
    }

    function escapeHtml(value) {
        return value
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    // ---- comparison --------------------------------------------------------

    async function startCompare() {
        const url = requireUrl();
        if (!url) {
            return;
        }
        $('compareBtn').disabled = true;
        try {
            await api('/api/compare/start', {
                url,
                transport: transport(),
                audio: audio(),
                seconds: Number($('compareSeconds').value) || 15,
                presetIds: pipelines.map((p) => p.id)
            });
            status('Comparing pipelines…');
            startComparePolling();
        } catch (err) {
            status('Could not start the comparison: ' + err.message, true);
            if (!controlsLocked) {
                $('compareBtn').disabled = false;
            }
        }
    }

    function startComparePolling() {
        stopComparePolling();
        setControlsBusy(true, 'comparing');
        pollCompare();
        compareTimer = setInterval(pollCompare, 1000);
        startMetricsPolling();
    }

    function stopComparePolling() {
        if (compareTimer) {
            clearInterval(compareTimer);
            compareTimer = null;
        }
    }

    async function pollCompare() {
        try {
            const data = await api('/api/compare/status');
            renderCompare(data);
            if (data.running) {
                $('state').textContent =
                    `comparing ${data.index + 1}/${data.total}` +
                    (data.currentPresetId ? ` — ${data.currentPresetId}` : '');
                return;
            }
            stopComparePolling();
            stopMetricsPolling();
            $('compareBtn').disabled = false;
            $('state').textContent = 'idle';
            setControlsBusy(false);
            const done = (data.rows || []).filter((r) => r.status === 'ok').length;
            status(`Comparison finished — ${done} pipeline(s) measured.`);
            $('overlay').textContent = 'Comparison finished.';
        } catch {
            // transient
        }
    }

    const ROWS = [
        { label: 'Result', get: (r) => statusLabel(r) },
        { label: 'CPU avg (per core) %', get: (r) => num(r.cpuAvg), best: 'min', raw: (r) => r.cpuAvg },
        { label: 'CPU peak %', get: (r) => num(r.cpuPeak), raw: (r) => r.cpuPeak },
        { label: 'GPU avg %', get: (r) => (r.gpuAvg === null ? 'n/a' : num(r.gpuAvg, 0)) },
        { label: 'RAM avg MB', get: (r) => num(r.ramAvg) },
        { label: 'Output FPS', get: (r) => num(r.fpsAvg) },
        { label: 'Resolution', get: (r) => r.resolution },
        { label: 'Codec / metadata', get: (r) => r.metadata },
        { label: 'Encoder bitrate kb/s', get: (r) => num(r.bitrateAvg, 0) },
        { label: 'File bitrate kb/s', get: (r) => num(r.bandwidthKbps, 0) },
        {
            label: 'File size',
            get: (r) => r.sizeLabel,
            best: 'min',
            raw: (r) => r.sizeBytes
        },
        { label: 'Encode speed ×', get: (r) => num(r.speed, 2) }
    ];

    function statusLabel(row) {
        switch (row.status) {
            case 'ok':
                return '✓';
            case 'failed':
                return '✗ ' + (row.detail || 'failed');
            case 'skipped':
                return '⊘ ' + (row.detail || 'not installed');
            case 'running':
                return '…';
            default:
                return 'pending';
        }
    }

    function renderCompare(data) {
        const rows = data.rows || [];
        if (!rows.length) {
            $('compareHead').innerHTML = '';
            $('compareBody').innerHTML = '';
            return;
        }

        $('compareHead').innerHTML =
            '<th>Metric</th>' +
            rows
                .map(
                    (r) =>
                        `<th class="${r.status === 'running' ? 'running' : ''}">${escapeHtml(
                            r.label
                        )}</th>`
                )
                .join('');

        const bestValues = {};
        for (const row of ROWS) {
            if (!row.best) {
                continue;
            }
            const values = rows
                .filter((r) => r.status === 'ok' && row.raw(r) !== null && row.raw(r) !== undefined)
                .map((r) => row.raw(r));
            if (values.length) {
                bestValues[row.label] = row.best === 'min' ? Math.min(...values) : Math.max(...values);
            }
        }

        $('compareBody').innerHTML = ROWS.map((row) => {
            const cells = rows
                .map((r) => {
                    const text = row.get(r);
                    let cls = 'num';
                    if (r.status === 'failed') {
                        cls += ' failed';
                    } else if (r.status === 'skipped') {
                        cls += ' skipped';
                    }
                    const isBest =
                        row.best &&
                        r.status === 'ok' &&
                        row.raw(r) !== null &&
                        row.raw(r) === bestValues[row.label];
                    if (isBest) {
                        cls += ' best';
                    }
                    return `<td class="${cls}">${escapeHtml(String(text))}</td>`;
                })
                .join('');
            return `<tr><th>${escapeHtml(row.label)}</th>${cells}</tr>`;
        }).join('');

        $('compareNote').textContent =
            `Each pipeline captured ${data.seconds}s. Lower CPU is better; ` +
            `green marks the best value in each row. ` +
            `Cameras need a few seconds before they start sending RTP, so short ` +
            `windows under-report file size and frame rate.`;
    }

    // ---- camera control ----------------------------------------------------

    function wirePtz() {
        document.querySelectorAll('.pad-btn[data-pan]').forEach((button) => {
            const pan = parseFloat(button.dataset.pan);
            const tilt = parseFloat(button.dataset.tilt);
            const begin = (event) => {
                event.preventDefault();
                ptzMove(pan, tilt, 0);
                if (ptzSafety) {
                    clearTimeout(ptzSafety);
                }
                ptzSafety = setTimeout(ptzStop, 2000);
            };
            button.addEventListener('mousedown', begin);
            button.addEventListener('mouseup', ptzStop);
            button.addEventListener('mouseleave', ptzStop);
            button.addEventListener('touchstart', begin, { passive: false });
            button.addEventListener('touchend', ptzStop);
        });

        [['zoomIn', 1], ['zoomOut', -1]].forEach(([id, direction]) => {
            const button = $(id);
            const begin = (event) => {
                event.preventDefault();
                ptzMove(0, 0, direction);
                if (ptzSafety) {
                    clearTimeout(ptzSafety);
                }
                ptzSafety = setTimeout(ptzStop, 2000);
            };
            button.addEventListener('mousedown', begin);
            button.addEventListener('mouseup', ptzStop);
            button.addEventListener('mouseleave', ptzStop);
            button.addEventListener('touchstart', begin, { passive: false });
            button.addEventListener('touchend', ptzStop);
        });

        $('padHome').addEventListener('click', ptzStop);
        $('presets').addEventListener('change', (event) => {
            const token = event.target.value;
            if (token) {
                ptzStop();
                api('/api/ptz/preset', { token }).catch((err) => status(err.message, true));
                event.target.value = '';
            }
        });
    }

    function ptzSpeed() {
        return Math.max(0.1, Math.min(1, parseFloat($('ptzSpeed').value) || 0.6));
    }

    function ptzMove(pan, tilt, zoom) {
        if (!ptzActive) {
            return;
        }
        const speed = ptzSpeed();
        api('/api/ptz/move', { pan: pan * speed, tilt: tilt * speed, zoom: zoom * speed }).catch(
            (err) => status('Camera control: ' + err.message, true)
        );
    }

    function ptzStop() {
        if (!ptzActive) {
            return;
        }
        if (ptzSafety) {
            clearTimeout(ptzSafety);
            ptzSafety = null;
        }
        api('/api/ptz/stop', {}).catch(() => { /* camera may already be idle */ });
    }

    async function probePtz() {
        // No URL is sent when the extension should reuse the running session,
        // so the password never has to be stored in the browser.
        const url = cameraUrl() || null;
        if (!url && !$('host').value.trim()) {
            return;
        }
        $('ptzHint').textContent = 'checking…';
        try {
            const result = await api('/api/ptz/probe', url ? { url } : {});
            ptzActive = !!result.supported;
            $('ptzCard').classList.toggle('hidden', !ptzActive);
            if (!ptzActive) {
                $('ptzHint').textContent = '';
                return;
            }
            $('ptzHint').textContent = 'ONVIF PTZ ready';
            const select = $('presets');
            select.innerHTML = '<option value="">presets…</option>';
            (result.presets || []).forEach((preset) => {
                const option = document.createElement('option');
                option.value = preset.token;
                option.textContent = preset.name || preset.token;
                select.appendChild(option);
            });
            select.classList.toggle('hidden', !(result.presets || []).length);
        } catch {
            ptzActive = false;
            $('ptzCard').classList.add('hidden');
        }
    }

    // ---- events ------------------------------------------------------------

    function connectEvents() {
        try {
            const source = new EventSource('/api/events');
            source.onmessage = (event) => {
                let payload = null;
                try {
                    payload = JSON.parse(event.data);
                } catch {
                    return;
                }
                if (payload.kind === 'status') {
                    status(payload.message.split('\n')[0], payload.isError);
                }
            };
        } catch {
            // polling still works without events
        }
    }

    boot();
    connectEvents();
})();
