/* globals acquireVsCodeApi, Hls */
(function () {
    'use strict';

    const vscode = acquireVsCodeApi();
    const $ = (id) => document.getElementById(id);

    const video = $('video');
    const playerStatus = $('player-status');
    const statusEl = $('status');

    let presets = [];
    let selectedPresetId = 'copy';
    let runningPresetId = null;
    let hls = null;
    let latestMetrics = {}; // presetId -> snapshot
    let playbackErrorReported = false;
    let ptzSupported = false;
    let ptzTimer = null;        // session elapsed timer
    let ptzSafety = null;       // auto-stop for continuous move
    let recordTicker = null;
    let lastReportPath = null;

    const modeEl = () => $('mode').value;   // 'live' | 'record'

    // ---- messaging ---------------------------------------------------------

    window.addEventListener('message', (event) => {
        const message = event.data;
        if (!message) {
            return;
        }
        switch (message.type) {
            case 'capabilities':
                renderCapabilities(message.capabilities);
                renderPresets(message.presets);
                break;
            case 'streamReady':
                attachHls(message.url);
                runningPresetId = message.presetId;
                playerStatus.textContent = 'Live: ' + presetLabel(message.presetId);
                startSessionTimer();
                break;
            case 'streamError':
                setStatus(message.message, true);
                playerStatus.textContent = 'Stream failed to start.';
                stopRecordProgress();
                break;
            case 'streamStopped':
                stopPlayer();
                runningPresetId = null;
                playerStatus.textContent = 'Stopped.';
                stopSessionTimer();
                stopRecordProgress();
                break;
            case 'recordCancelled':
                setStatus('Recording cancelled.');
                playerStatus.textContent = 'Stopped.';
                stopRecordProgress();
                break;
            case 'status':
                setStatus(message.message, message.isError);
                break;
            case 'metrics':
                latestMetrics[message.presetId] = message.snapshot;
                renderMetrics(message.presetId, message.snapshot);
                break;
            case 'ptz':
                renderPtz(message);
                break;
            case 'report':
                renderReport(message);
                break;
            case 'benchmarkProgress':
                setStatus(
                    `Benchmark ${message.index + 1}/${message.total}: ${presetLabel(message.presetId)}…`
                );
                break;
            case 'benchmarkDone':
                renderBenchmark(message.results);
                break;
            default:
                break;
        }
    });
    vscode.postMessage({ type: 'ready' });

    // ---- buttons -----------------------------------------------------------

    $('start-btn').addEventListener('click', () => {
        const url = $('stream-url').value.trim();
        if (!url) {
            setStatus('Enter a camera URL (rtsp://… or rtmp://…) first.', true);
            return;
        }
        const common = {
            url,
            presetId: selectedPresetId,
            transport: $('transport').value,
            audio: $('audio').checked
        };

        if (modeEl() === 'record') {
            const seconds = parseInt($('record-seconds').value, 10) || 60;
            setStatus(`Recording ${seconds}s with ${presetLabel(selectedPresetId)}…`);
            startRecordProgress(seconds);
            vscode.postMessage({ type: 'record', ...common, seconds });
            return;
        }

        setStatus('Starting ' + presetLabel(selectedPresetId) + '…');
        vscode.postMessage({ type: 'start', ...common });
    });

    $('stop-btn').addEventListener('click', () => vscode.postMessage({ type: 'stop' }));

    $('mode').addEventListener('change', () => {
        const recording = modeEl() === 'record';
        $('start-btn').textContent = recording ? 'Start recording' : 'Start';
        $('record-seconds-wrap').classList.toggle('hidden', !recording);
        $('record-progress').classList.add('hidden');
    });
    $('mode').dispatchEvent(new Event('change'));

    $('benchmark-btn').addEventListener('click', () => {
        const url = $('stream-url').value.trim();
        if (!url) {
            setStatus('Enter a camera URL before benchmarking.', true);
            return;
        }
        const seconds = parseInt($('bench-seconds').value, 10) || 12;
        const ids = presets
            .filter((p) => !p.disabled)
            .map((p) => p.id);
        setStatus(`Benchmarking ${ids.length} pipelines (${seconds}s each)…`);
        vscode.postMessage({
            type: 'benchmark',
            url,
            presetIds: ids,
            seconds,
            transport: $('transport').value,
            audio: $('audio').checked
        });
    });

    $('clear-btn').addEventListener('click', () => {
        latestMetrics = {};
        $('compare-body').innerHTML = '';
    });

    $('open-report-btn').addEventListener('click', () => {
        if (lastReportPath) {
            vscode.postMessage({ type: 'openReport', path: lastReportPath });
        }
    });

    // ---- camera control ----------------------------------------------------

    function ptzSpeed() {
        return Math.max(0.1, Math.min(1, parseFloat($('ptz-speed').value) || 0.6));
    }

    function ptzMove(pan, tilt, zoom) {
        if (!ptzSupported) {
            return;
        }
        const speed = ptzSpeed();
        vscode.postMessage({
            type: 'ptzMove',
            pan: pan * speed,
            tilt: tilt * speed,
            zoom: zoom * speed
        });
    }

    function ptzStop() {
        if (!ptzSupported) {
            return;
        }
        if (ptzSafety) {
            clearTimeout(ptzSafety);
            ptzSafety = null;
        }
        vscode.postMessage({ type: 'ptzStop' });
    }

    /** Press-and-hold: move on press, stop on release (with a safety timeout). */
    document.querySelectorAll('.ptz-btn[data-pan]').forEach((button) => {
        const pan = parseFloat(button.dataset.pan);
        const tilt = parseFloat(button.dataset.tilt);
        const begin = (event) => {
            event.preventDefault();
            ptzMove(pan, tilt, 0);
            if (ptzSafety) {
                clearTimeout(ptzSafety);
            }
            // Never let a lost mouseup leave the camera spinning.
            ptzSafety = setTimeout(ptzStop, 2000);
        };
        button.addEventListener('mousedown', begin);
        button.addEventListener('mouseup', ptzStop);
        button.addEventListener('mouseleave', ptzStop);
        button.addEventListener('touchstart', begin, { passive: false });
        button.addEventListener('touchend', ptzStop);
    });

    [['ptz-zoom-in', 1], ['ptz-zoom-out', -1]].forEach(([id, direction]) => {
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

    $('ptz-home').addEventListener('click', ptzStop);

    $('ptz-presets').addEventListener('change', (event) => {
        const token = event.target.value;
        if (token) {
            ptzStop();
            vscode.postMessage({ type: 'ptzPreset', token });
            event.target.value = '';
        }
    });

    $('stream-url').addEventListener('change', () => {
        const url = $('stream-url').value.trim();
        if (url) {
            vscode.postMessage({ type: 'ptzProbe', url });
        }
    });

    $('cap-ffmpeg').addEventListener('click', () => {
        const capabilities = window.__capabilities;
        if (capabilities && !capabilities.ffmpeg) {
            setStatus('Installing FFmpeg…');
            vscode.postMessage({ type: 'installFfmpeg' });
        }
    });

    // ---- rendering ---------------------------------------------------------

    function renderCapabilities(capabilities) {
        window.__capabilities = capabilities;
        setBadge('cap-ffmpeg', capabilities.ffmpeg ? 'FFmpeg ✓' : 'FFmpeg ✗');
        setBadge('cap-nvidia', capabilities.nvidiaSmi ? 'NVENC ✓' : 'NVENC ✗');
        setBadge('cap-gst', capabilities.gstreamer ? 'GStreamer ✓' : 'GStreamer ✗');
        $('cap-ffmpeg').classList.toggle('badge-action', !capabilities.ffmpeg);
        if (!capabilities.ffmpeg) {
            setStatus('FFmpeg not found — click the FFmpeg badge to download it automatically.', true);
        }
    }

    function setBadge(id, text) {
        const el = $(id);
        el.textContent = text;
        el.classList.toggle('badge-off', text.endsWith('✗'));
    }

    function renderPresets(presetList) {
        presets = presetList;
        const container = $('presets');
        container.innerHTML = '';
        presets.forEach((preset) => {
            const card = document.createElement('div');
            card.className = 'preset-card';
            card.dataset.id = preset.id;

            const label = document.createElement('span');
            label.className = 'preset-label';
            label.textContent = preset.label;
            card.appendChild(label);

            const detail = document.createElement('span');
            detail.className = 'preset-detail';
            detail.textContent = preset.detail;
            card.appendChild(detail);

            container.appendChild(card);
        });
        refreshPresetStates();
        selectPreset(selectedPresetId);
    }

    function refreshPresetStates() {
        const capabilities = window.__capabilities;
        document.querySelectorAll('.preset-card').forEach((card) => {
            const preset = presets.find((p) => p.id === card.dataset.id);
            if (!preset) {
                return;
            }
            const disabled =
                (preset.backend === 'ffmpeg' && capabilities && !capabilities.ffmpeg) ||
                (preset.backend === 'gstreamer' && capabilities && !capabilities.gstreamer);
            preset.disabled = !!disabled;
            card.classList.toggle('disabled', !!disabled);
            if (disabled) {
                card.querySelector('.preset-detail').textContent =
                    preset.detail + ' — not available on this system.';
            }
        });
    }

    function selectPreset(id) {
        selectedPresetId = id;
        document.querySelectorAll('.preset-card').forEach((card) => {
            const active = card.dataset.id === id;
            card.classList.toggle('active', active);
            if (active) {
                card.querySelector('.preset-detail').textContent =
                    presets.find((p) => p.id === id)?.detail || '';
            }
        });
    }

    document.addEventListener('click', (event) => {
        const card = event.target.closest('.preset-card');
        if (card && !card.classList.contains('disabled')) {
            selectPreset(card.dataset.id);
            setStatus('Pipeline: ' + presetLabel(card.dataset.id));
        }
    });

    function presetLabel(id) {
        const preset = presets.find((p) => p.id === id);
        return preset ? preset.label : id;
    }

    function renderMetrics(presetId, snapshot) {
        $('metric-preset').textContent = '· ' + presetLabel(presetId);
        setGauge('m-cpu', snapshot.cpuPercent);
        setGauge('m-ram', snapshot.ramMB);
        setGauge('m-commit', snapshot.commitMB);
        setGauge('m-gpu', snapshot.gpuPercent === null ? 'N/A' : snapshot.gpuPercent);
        setGauge('m-vram', snapshot.vramMB === null ? 'N/A' : snapshot.vramMB);
        setGauge('m-shared', snapshot.sharedMB === null ? 'N/A' : snapshot.sharedMB);
        setGauge('m-fps', snapshot.fps === null ? '—' : snapshot.fps);
        setGauge('m-bitrate', snapshot.bitrateKbps === null ? '—' : snapshot.bitrateKbps);
        setGauge('m-speed', snapshot.speed === null ? '—' : snapshot.speed);
        renderCompareTable();
    }

    function setGauge(id, value) {
        $(id).textContent = typeof value === 'number' ? round1(value) : value;
    }

    function renderCompareTable() {
        const body = $('compare-body');
        body.innerHTML = '';
        const rows = Object.entries(latestMetrics)
            .map(([presetId, snapshot]) => ({ presetId, snapshot }))
            .sort((a, b) => a.snapshot.cpuPercent - b.snapshot.cpuPercent);

        rows.forEach((row, index) => {
            const tr = document.createElement('tr');
            if (index === 0 && rows.length > 1) {
                tr.className = 'best';
            }
            tr.innerHTML =
                '<td>' + presetLabel(row.presetId) + '</td>' +
                '<td>' + round1(row.snapshot.cpuPercent) + '</td>' +
                '<td>' + round1(row.snapshot.ramMB) + '</td>' +
                '<td>' + (row.snapshot.gpuPercent === null ? '—' : round1(row.snapshot.gpuPercent)) + '</td>' +
                '<td>' + (row.snapshot.vramMB === null ? '—' : round1(row.snapshot.vramMB)) + '</td>' +
                '<td>' + (row.snapshot.fps === null ? '—' : round1(row.snapshot.fps)) + '</td>' +
                '<td>' + (row.snapshot.bitrateKbps === null ? '—' : round1(row.snapshot.bitrateKbps)) + '</td>';
            body.appendChild(tr);
        });
    }

    function renderBenchmark(results) {
        latestMetrics = {};
        results.forEach((result) => {
            if (result.snapshot) {
                latestMetrics[result.presetId] = result.snapshot;
            }
        });
        renderCompareTable();

        const failures = results.filter((r) => r.error);
        if (failures.length > 0) {
            setStatus(
                'Benchmark done. Failed: ' +
                failures.map((f) => presetLabel(f.presetId) + ' (' + f.error + ')').join('; '),
                true
            );
        } else {
            const ordered = results
                .filter((r) => r.snapshot)
                .sort((a, b) => a.snapshot.cpuPercent - b.snapshot.cpuPercent);
            if (ordered.length > 0) {
                const winner = ordered[0];
                setStatus(
                    'Benchmark done. Lowest CPU: ' + presetLabel(winner.presetId) +
                    ' (' + round1(winner.snapshot.cpuPercent) + '% CPU, ' +
                    round1(winner.snapshot.ramMB) + ' MB RAM).'
                );
            } else {
                setStatus('Benchmark done.', true);
            }
        }
    }

    // ---- playback ----------------------------------------------------------

    function attachHls(url) {
        stopPlayer();
        playbackErrorReported = false;
        playerStatus.textContent = 'Connecting…';
        if (window.Hls && Hls.isSupported()) {
            hls = new Hls({
                liveDurationInfinity: true,
                maxBufferLength: 10,
                maxMaxBufferLength: 15,
                manifestLoadingMaxRetry: 10,
                levelLoadingMaxRetry: 10,
                fragLoadingMaxRetry: 10
            });
            hls.loadSource(url);
            hls.attachMedia(video);
            hls.on(Hls.Events.ERROR, (_event, data) => {
                if (!data.fatal) {
                    return;
                }
                // A decoder the browser advertised but cannot actually
                // initialise kills the whole pipeline. Let the extension
                // restart without audio rather than giving up.
                if (
                    data.type === Hls.ErrorTypes.MEDIA_ERROR &&
                    !playbackErrorReported
                ) {
                    playbackErrorReported = true;
                    playerStatus.textContent = 'Retrying without audio…';
                    vscode.postMessage({ type: 'playbackError', detail: data.details });
                    return;
                }
                setStatus('Playback error: ' + data.type + ' (' + data.details + ')', true);
                if (hls) {
                    hls.destroy();
                    hls = null;
                }
            });
        } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
            video.src = url;
        } else {
            setStatus('This browser cannot play HLS streams.', true);
        }
    }

    function stopPlayer() {
        if (hls) {
            hls.destroy();
            hls = null;
        }
        video.pause();
        video.removeAttribute('src');
        video.load();
    }

    // ---- camera control rendering ------------------------------------------

    function renderPtz(message) {
        const section = $('ptz-section');
        const pad = $('ptz-pad');

        if (message.probing) {
            section.classList.remove('hidden');
            pad.classList.add('disabled');
            ptzSupported = false;
            setStatus('Checking whether this camera supports pan/tilt/zoom…');
            return;
        }

        ptzSupported = !!message.supported;
        if (!ptzSupported) {
            section.classList.add('hidden');
            if (message.reason) {
                setStatus('Camera control unavailable: ' + message.reason + ' (streaming is unaffected).');
            }
            return;
        }

        section.classList.remove('hidden');
        pad.classList.remove('disabled');
        setStatus('Camera control ready — use the arrows to move the view.');

        const select = $('ptz-presets');
        select.innerHTML = '<option value="">presets…</option>';
        (message.presets || []).forEach((preset) => {
            const option = document.createElement('option');
            option.value = preset.token;
            option.textContent = preset.name || preset.token;
            select.appendChild(option);
        });
        select.classList.toggle('hidden', !(message.presets || []).length);
    }

    // ---- session timer and record progress ---------------------------------

    function startSessionTimer() {
        stopSessionTimer();
        const startedAt = Date.now();
        $('session-timer').textContent = '0:00';
        ptzTimer = setInterval(() => {
            const seconds = Math.floor((Date.now() - startedAt) / 1000);
            const mm = Math.floor(seconds / 60);
            const ss = String(seconds % 60).padStart(2, '0');
            $('session-timer').textContent = `${mm}:${ss}`;
        }, 500);
    }

    function stopSessionTimer() {
        if (ptzTimer) {
            clearInterval(ptzTimer);
            ptzTimer = null;
        }
    }

    function startRecordProgress(totalSeconds) {
        stopRecordProgress();
        const startedAt = Date.now();
        $('record-progress').classList.remove('hidden');
        const render = () => {
            const elapsed = (Date.now() - startedAt) / 1000;
            const fraction = Math.min(1, elapsed / totalSeconds);
            $('record-fill').style.width = (fraction * 100).toFixed(1) + '%';
            const left = Math.max(0, Math.ceil(totalSeconds - elapsed));
            $('record-label').textContent =
                `Recording… ${left}s left` + (fraction >= 1 ? ' (finishing)' : '');
        };
        render();
        recordTicker = setInterval(render, 500);
    }

    function stopRecordProgress() {
        if (recordTicker) {
            clearInterval(recordTicker);
            recordTicker = null;
        }
        $('record-progress').classList.add('hidden');
        $('record-fill').style.width = '0%';
    }

    // ---- report rendering --------------------------------------------------

    function renderReport(message) {
        const report = message.report;
        lastReportPath = message.markdownPath || null;
        $('report-section').classList.remove('hidden');
        $('open-report-btn').classList.toggle('hidden', !lastReportPath);

        const metric = (stats, unit, digits) => {
            if (!stats || stats.avg === null) {
                return 'N/A';
            }
            const value = stats.avg.toFixed(digits ?? 1).replace(/\.0+$/, '');
            const peak = stats.peak === null ? '—' : stats.peak.toFixed(digits ?? 1).replace(/\.0+$/, '');
            return `${value}${unit || ''} <span class="repr-peak">peak ${peak}${unit || ''}</span>`;
        };

        const rows = [
            ['Mode', report.mode === 'live' ? 'Live stream' : 'Recording'],
            ['Pipeline', report.presetLabel],
            ['Duration', report.durationSec.toFixed(1) + ' s'],
            ['Samples', String(report.sampleCount)],
            ['CPU (per core)', metric(report.cpuPercent, '%')],
            ['CPU (of all cores)', allCore(report.cpuPercent)],
            ['RAM', metric(report.ramMB, ' MB')],
            ['GPU', metric(report.gpuPercent, '%', 0)],
            ['VRAM', metric(report.vramMB, ' MB', 0)],
            ['Output FPS', metric(report.fps, '', 1)],
            ['Bitrate', metric(report.bitrateKbps, ' kb/s', 0)],
            ['Speed', report.speed.avg === null ? 'N/A' : report.speed.avg.toFixed(2) + '×']
        ];
        if (report.outputBytes) {
            rows.splice(3, 0, ['File size', formatBytes(report.outputBytes)]);
        }

        $('report-summary').innerHTML = rows
            .map(
                ([label, value]) =>
                    `<div class="repr-row"><span class="repr-label">${label}</span>` +
                    `<span class="repr-value">${value}</span></div>`
            )
            .join('');

        $('report-notes').innerHTML = (report.notes || [])
            .map((note) => `<div class="repr-note">${note}</div>`)
            .join('');

        setStatus(
            `Report ready — average CPU ${report.cpuPercent.avg ?? '—'}% of one core, ` +
                `peak ${report.cpuPercent.peak ?? '—'}%.`
        );
    }

    function allCore(stats) {
        if (!stats || stats.avg === null) {
            return 'N/A';
        }
        // navigator.hardwareConcurrency counts logical cores.
        const cores = navigator.hardwareConcurrency || 1;
        return (stats.avg / cores).toFixed(2) + '%';
    }

    function formatBytes(bytes) {
        const units = ['B', 'KB', 'MB', 'GB'];
        let value = bytes;
        let unit = 0;
        while (value >= 1024 && unit < units.length - 1) {
            value /= 1024;
            unit++;
        }
        return `${value.toFixed(value < 10 && unit > 0 ? 1 : 0)} ${units[unit]}`;
    }

    // ---- misc --------------------------------------------------------------

    function setStatus(text, isError) {
        statusEl.textContent = text || '';
        statusEl.classList.toggle('error', !!isError);
    }

    function round1(value) {
        return Math.round(value * 10) / 10;
    }
})();
