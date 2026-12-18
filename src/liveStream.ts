import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import { spawn, execFile, ChildProcess } from 'child_process';
import { ensureFfmpeg, findFfmpeg } from './ffmpeg';
import { findMediamtx, MediaMtxRelay } from './mediamtx';
import {
    CaptureMode,
    ComputeReport,
    MetricStats,
    redactUrl
} from './report';

/**
 * Live Stream Lab backend.
 *
 * Pulls a camera stream (RTSP/RTMP) with a locally spawned pipeline
 * (system FFmpeg or gst-launch-1.0), re-serves it as HLS on 127.0.0.1 for the
 * webview, and samples compute metrics (CPU / RAM / commit / GPU / shared
 * memory) plus encoder progress (fps / bitrate / speed) of the running
 * pipeline process.
 */

/**
 * Where a pipeline sends its output: an HLS playlist for previewing, or a
 * single file for capture.
 */
export type PipelineSink =
    | { kind: 'hls'; playlist: string; workDir: string }
    | { kind: 'file'; path: string; seconds: number | null };

export interface PipelinePreset {
    id: string;
    label: string;
    detail: string;
    backend: 'ffmpeg' | 'gstreamer' | 'mediamtx';
    /** Absent for the MediaMTX relay, which is configured rather than invoked. */
    buildArgs?: (
        inputUrl: string,
        sink: PipelineSink,
        transport: RtspTransport,
        audio: boolean
    ) => string[];
}

/** RTP transport used to pull the camera stream. */
export type RtspTransport = 'tcp' | 'udp';

export function normalizeTransport(value: unknown): RtspTransport {
    return value === 'udp' ? 'udp' : 'tcp';
}

/**
 * Audio output options.
 *
 * Camera audio (G.711 A-law, G.722, …) cannot be transmuxed into MSE, so it is
 * always re-encoded to AAC. Some builds of VS Code's Chromium report AAC as
 * supported but have no working audio decoder, which makes playback fail
 * outright — hence the ability to drop the track entirely.
 */
function audioArgs(audio: boolean): string[] {
    return audio ? ['-c:a', 'aac', '-b:a', '96k', '-ar', '44100'] : ['-an'];
}

/** Output arguments for the requested sink. */
function sinkArgs(sink: PipelineSink): string[] {
    if (sink.kind === 'hls') {
        return [
            '-f', 'hls',
            '-hls_time', '2',
            '-hls_list_size', '6',
            '-hls_flags', 'delete_segments+append_list+omit_endlist',
            sink.playlist
        ];
    }
    const duration = sink.seconds ? ['-t', String(sink.seconds)] : [];
    return [...duration, '-f', 'matroska', '-y', sink.path];
}

export interface MetricsSnapshot {
    cpuPercent: number;
    ramMB: number;
    commitMB: number;
    gpuPercent: number | null;
    vramMB: number | null;
    sharedMB: number | null;
    fps: number | null;
    bitrateKbps: number | null;
    speed: number | null;
    ts: number;
}

export interface Capabilities {
    ffmpeg: string | null;
    nvidiaSmi: boolean;
    gstreamer: boolean;
    mediamtx: boolean;
}

export interface BenchmarkResult {
    presetId: string;
    snapshot: MetricsSnapshot | null;
    error?: string;
}

const FFMPEG_LIVE_IN = (transport: RtspTransport): string[] => [
    '-hide_banner', '-loglevel', 'info',
    '-rtsp_transport', transport,
    '-fflags', 'nobuffer',
    '-flags', 'low_delay'
];

export const PRESETS: PipelinePreset[] = [
    {
        id: 'copy',
        label: '1. Remux (stream copy)',
        detail: 'No re-encode. Near-zero CPU — only container repackaging. Works best with H.264 cameras.',
        backend: 'ffmpeg',
        buildArgs: (url, sink, transport, audio) => [
            ...FFMPEG_LIVE_IN(transport),
            '-i', url,
            '-c', 'copy',
            ...audioArgs(audio),
            ...sinkArgs(sink)
        ]
    },
    {
        id: 'libx264',
        label: '2. Software H.264 (libx264)',
        detail: 'CPU encode, no GPU. Ultrafast/zerolatency tuning for live latency.',
        backend: 'ffmpeg',
        buildArgs: (url, sink, transport, audio) => [
            ...FFMPEG_LIVE_IN(transport),
            '-i', url,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-g', '50', '-sc_threshold', '0',
            ...audioArgs(audio),
            ...sinkArgs(sink)
        ]
    },
    {
        id: 'libx265',
        label: '3. Software HEVC (libx265)',
        detail: 'HEVC software encode — the most CPU-heavy option of the five.',
        backend: 'ffmpeg',
        buildArgs: (url, sink, transport, audio) => [
            ...FFMPEG_LIVE_IN(transport),
            '-i', url,
            '-c:v', 'libx265', '-preset', 'ultrafast', '-tune', 'zerolatency',
            '-g', '50', '-x265-params', 'log-level=error',
            ...audioArgs(audio),
            ...sinkArgs(sink)
        ]
    },
    {
        id: 'nvenc',
        label: '4. NVIDIA NVENC (h264_nvenc)',
        detail: 'GPU encode — offloads the CPU. Requires an NVIDIA GPU with drivers.',
        backend: 'ffmpeg',
        buildArgs: (url, sink, transport, audio) => [
            ...FFMPEG_LIVE_IN(transport),
            '-i', url,
            '-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'll',
            '-rc', 'cbr', '-b:v', '2M',
            '-g', '50',
            ...audioArgs(audio),
            ...sinkArgs(sink)
        ]
    },
    {
        id: 'gstreamer',
        label: '5. GStreamer pipeline',
        detail: 'Alternative backend (gst-launch-1.0). Only available when GStreamer is installed.',
        backend: 'gstreamer',
        buildArgs: (url, sink, transport) => {
            const output =
                sink.kind === 'hls'
                    ? [
                        '!', 'mpegtsmux', '!', 'hlssink2',
                        `playlist-location=${sink.playlist}`,
                        `location=${path.join(sink.workDir, 'seg%05d.ts')}`,
                        'target-duration=2', 'max-files=6'
                    ]
                    : ['!', 'matroskamux', '!', 'filesink', `location=${sink.path}`];
            return [
                '-q',
                'rtspsrc', `location=${url}`, 'latency=0', `protocols=${transport}`,
                '!', 'rtph264depay', '!', 'h264parse', '!', 'queue',
                ...output
            ];
        }
    },
    {
        id: 'mediamtx',
        label: '6. MediaMTX relay',
        detail:
            'Standalone streaming server: pulls the camera once and republishes it ' +
            'without re-encoding. Requires MediaMTX.',
        backend: 'mediamtx'
    }
];

interface RunningSession {
    presetId: string;
    presetLabel: string;
    backend: string;
    mode: CaptureMode;
    inputUrl: string;
    transport: RtspTransport;
    audio: boolean;
    startedAtMs: number;
    proc: ChildProcess | null;
    workDir: string;
    server: http.Server | null;
    port: number;
    /** Every process whose cost belongs to this session (relay + capture). */
    pids: number[];
    /** Present when the pipeline runs a MediaMTX relay. */
    relay: MediaMtxRelay | null;
    /** Extra processes to terminate on cleanup. */
    helpers: ChildProcess[];
    stderrTail: string;
    progress: { fps: number | null; bitrateKbps: number | null; speed: number | null };
    metricsTimer: NodeJS.Timeout | null;
    lastCpuSeconds: number;
    lastWallMs: number;
    segmentBytes: number;
    segmentTs: number;
    latestSnapshot: MetricsSnapshot | null;
    samples: MetricsSnapshot[];
    stoppedByUser: boolean;
    outputPath?: string;
    outputBytes?: number;
    notes: string[];
}

export class LiveStreamManager {
    private session: RunningSession | null = null;
    private ffmpegPath: string | null = null;
    private recordingDone: ((report: ComputeReport) => void) | null = null;
    private recordingFail: ((err: Error) => void) | null = null;

    public onMetrics: ((presetId: string, snapshot: MetricsSnapshot) => void) | null = null;
    public onStatus: ((message: string, isError?: boolean) => void) | null = null;

    public get activePresetId(): string | null {
        return this.session?.presetId ?? null;
    }

    public get activeMode(): CaptureMode | null {
        return this.session?.mode ?? null;
    }

    public static async detectCapabilities(): Promise<Capabilities> {
        const [ffmpeg, nvidiaSmi, gstreamer, mediamtx] = await Promise.all([
            findFfmpeg(),
            detectBinary(
                process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi',
                ['--query-gpu=name', '--format=csv,noheader']
            ),
            detectBinary(
                process.platform === 'win32' ? 'gst-launch-1.0.exe' : 'gst-launch-1.0',
                ['--version']
            ),
            findMediamtx()
        ]);
        return { ffmpeg: ffmpeg ?? null, nvidiaSmi, gstreamer, mediamtx: !!mediamtx };
    }

    /** Resolves the executable for a preset, or throws with a clear reason. */
    private async resolveExecutable(preset: PipelinePreset): Promise<string> {
        if (preset.backend === 'ffmpeg') {
            return this.requireFfmpeg();
        }
        if (preset.backend === 'gstreamer') {
            const available = await detectBinary(
                process.platform === 'win32' ? 'gst-launch-1.0.exe' : 'gst-launch-1.0',
                ['--version']
            );
            if (!available) {
                throw new Error('GStreamer (gst-launch-1.0) was not found on this system.');
            }
            return process.platform === 'win32' ? 'gst-launch-1.0.exe' : 'gst-launch-1.0';
        }
        const mediamtx = await findMediamtx();
        if (!mediamtx) {
            throw new Error('MediaMTX was not found. Install it to use the relay pipeline.');
        }
        return mediamtx;
    }

    /** Starts a pipeline. Stops any pipeline currently running. */
    public async start(
        preset: PipelinePreset,
        inputUrl: string,
        transport: RtspTransport = 'tcp',
        audio = true
    ): Promise<string> {
        await this.stop();
        const executable = await this.resolveExecutable(preset);
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-live-'));

        // The relay publishes its own HLS, so no local file server is needed.
        if (preset.backend === 'mediamtx') {
            const relay = new MediaMtxRelay(executable);
            const endpoints = await relay.start({
                source: { url: inputUrl, transport },
                workDir
            });
            const session: RunningSession = {
                ...this.baseSession(preset, 'live', inputUrl, transport, audio),
                proc: null,
                workDir,
                server: null,
                port: endpoints.hlsPort,
                pids: [relay.pid].filter((id) => id > 0),
                relay,
                helpers: []
            };
            session.notes.push(
                'MediaMTX republishes the camera without re-encoding, so its cost is the network relay only.'
            );
            this.session = session;
            this.watchRelay(session, preset, relay);
            this.wireSession(session, preset);
            this.onStatus?.(`${preset.label} started.`);
            return endpoints.hlsUrl;
        }

        const playlist = path.join(workDir, 'index.m3u8');
        const port = await getFreePort();

        const server = http.createServer((req, res) => {
            const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
            const filePath = path.join(workDir, path.basename(urlPath === '/' ? 'index.m3u8' : urlPath));
            // CORS must be set on every response, including 404s: the player
            // polls the playlist before the first segment exists, and a 404
            // without the header is rejected as a fatal CORS failure.
            const headers: Record<string, string> = {
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'no-store'
            };
            fs.readFile(filePath, (err, data) => {
                if (err) {
                    res.writeHead(404, headers);
                    res.end('Not found');
                    return;
                }
                res.writeHead(200, {
                    ...headers,
                    'Content-Type': filePath.endsWith('.m3u8')
                        ? 'application/vnd.apple.mpegurl'
                        : filePath.endsWith('.ts')
                            ? 'video/mp2t'
                            : 'application/octet-stream'
                });
                res.end(data);
            });
        });
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(port, '127.0.0.1', resolve);
        });

        const proc = spawn(
            executable,
            preset.buildArgs!(inputUrl, { kind: 'hls', playlist, workDir }, transport, audio),
            { windowsHide: true }
        );

        const session: RunningSession = {
            ...this.baseSession(preset, 'live', inputUrl, transport, audio),
            proc,
            workDir,
            server,
            port,
            pids: [proc.pid ?? 0].filter((id) => id > 0),
            relay: null,
            helpers: []
        };
        this.session = session;
        this.wireSession(session, preset);

        this.onStatus?.(`${preset.label} started.`);
        return `http://127.0.0.1:${port}/index.m3u8`;
    }

    /**
     * Captures the camera to a single file for `seconds` while sampling compute.
     * Resolves with the report once the pipeline stops — either because the
     * duration elapsed or because `stop()` was called.
     */
    public async record(
        preset: PipelinePreset,
        inputUrl: string,
        transport: RtspTransport,
        audio: boolean,
        seconds: number | null,
        outputPath: string
    ): Promise<ComputeReport> {
        await this.stop();
        const executable = await this.resolveExecutable(preset);

        // A scratch dir keeps `cleanup()` from ever touching the output folder.
        const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-live-'));
        fs.mkdirSync(path.dirname(outputPath), { recursive: true });

        const done = new Promise<ComputeReport>((resolve, reject) => {
            this.recordingDone = resolve;
            this.recordingFail = reject;
        });

        // MediaMTX captures nothing itself, so the file is written by an FFmpeg
        // stream copy reading from the relay. Both processes are measured.
        if (preset.backend === 'mediamtx') {
            const relay = new MediaMtxRelay(executable);
            const endpoints = await relay.start({
                source: { url: inputUrl, transport },
                workDir
            });
            const ffmpeg = await this.requireFfmpeg();
            const helper = spawn(
                ffmpeg,
                [
                    '-hide_banner', '-loglevel', 'info', '-nostdin',
                    '-rtsp_transport', 'tcp',
                    '-i', endpoints.rtspUrl,
                    ...(seconds ? ['-t', String(seconds)] : []),
                    '-c', 'copy',
                    '-f', 'matroska', '-y', outputPath
                ],
                { windowsHide: true }
            );

            const session: RunningSession = {
                ...this.baseSession(preset, 'recording', inputUrl, transport, audio),
                proc: helper,
                workDir,
                server: null,
                port: 0,
                pids: [relay.pid, helper.pid ?? 0].filter((id) => id > 0),
                relay,
                helpers: [helper],
                outputPath
            };
            session.notes.push(
                'MediaMTX republishes without re-encoding; total CPU covers the relay ' +
                    'plus the stream copy that wrote the file.'
            );
            this.session = session;
            this.watchRelay(session, preset, relay);
            this.wireSession(session, preset);

            this.onStatus?.(
                `${preset.label} recording${seconds ? ` for ${seconds}s` : ''} → ` +
                    `${path.basename(outputPath)}`
            );
            return done;
        }

        const proc = spawn(
            executable,
            preset.buildArgs!(
                inputUrl,
                { kind: 'file', path: outputPath, seconds },
                transport,
                audio
            ),
            { windowsHide: true }
        );

        const session: RunningSession = {
            ...this.baseSession(preset, 'recording', inputUrl, transport, audio),
            proc,
            workDir,
            server: null,
            port: 0,
            pids: [proc.pid ?? 0].filter((id) => id > 0),
            relay: null,
            helpers: [],
            outputPath
        };
        this.session = session;
        this.wireSession(session, preset);

        this.onStatus?.(
            `${preset.label} recording${seconds ? ` for ${seconds}s` : ''} → ` +
                `${path.basename(outputPath)}`
        );
        return done;
    }

    /** Reports a relay that dies on its own, and finishes any recording. */
    private watchRelay(session: RunningSession, preset: PipelinePreset, relay: MediaMtxRelay): void {
        relay.onExit = (code) => {
            if (this.session !== session || session.stoppedByUser) {
                return;
            }
            if (code !== 0) {
                this.onStatus?.(`${preset.label} relay exited with code ${code}.`, true);
            }
            this.finish(session, code);
        };
    }

    public async stop(): Promise<void> {
        const session = this.session;
        if (!session) {
            return;
        }
        session.stoppedByUser = true;
        this.cleanup(session);
    }

    /** Runs every available preset for N seconds each and collects snapshots. */
    public async benchmark(
        inputUrl: string,
        presetIds: string[],
        secondsPerPreset: number,
        onProgress: (index: number, total: number, presetId: string) => void,
        transport: RtspTransport = 'tcp',
        audio = true
    ): Promise<BenchmarkResult[]> {
        const presets = PRESETS.filter((p) => presetIds.includes(p.id));
        const results: BenchmarkResult[] = [];
        for (let i = 0; i < presets.length; i++) {
            const preset = presets[i];
            onProgress(i, presets.length, preset.id);
            try {
                await this.start(preset, inputUrl, transport, audio);
                // Keep our own handle: the manager drops its session reference
                // when the process exits, and the samples still matter.
                const session = this.session;
                await delay(secondsPerPreset * 1000);

                const exited = session?.proc ? session.proc.exitCode : null;
                if (exited !== null && exited !== 0) {
                    // A crashed pipeline can still have collected a few samples,
                    // but they are post-mortem zeros and would make it look like
                    // the cheapest option.
                    results.push({
                        presetId: preset.id,
                        snapshot: null,
                        error: session
                            ? describePipelineFailure(session, exited)
                            : `pipeline exited with code ${exited}`
                    });
                } else if (session && session.samples.length) {
                    results.push({
                        presetId: preset.id,
                        snapshot: averageSamples(session.samples)
                    });
                } else {
                    // Never drop a pipeline silently: a missing result would
                    // read as "this pipeline is fine but wasn't measured".
                    results.push({
                        presetId: preset.id,
                        snapshot: null,
                        error:
                            'no compute samples were collected — the sampling window ' +
                            'was too short for this machine'
                    });
                }
                await this.stop();
            } catch (err) {
                results.push({
                    presetId: preset.id,
                    snapshot: null,
                    error: err instanceof Error ? err.message : String(err)
                });
                await this.stop();
            }
        }
        return results;
    }

    public dispose(): void {
        void this.stop();
    }

    // ---- internals ---------------------------------------------------------

    private baseSession(
        preset: PipelinePreset,
        mode: CaptureMode,
        inputUrl: string,
        transport: RtspTransport,
        audio: boolean
    ): Omit<RunningSession, 'proc' | 'workDir' | 'server' | 'port' | 'pids' | 'relay' | 'helpers'> {
        return {
            presetId: preset.id,
            presetLabel: preset.label,
            backend: preset.backend,
            mode,
            inputUrl,
            transport,
            audio,
            startedAtMs: Date.now(),
            stderrTail: '',
            progress: { fps: null, bitrateKbps: null, speed: null },
            metricsTimer: null,
            lastCpuSeconds: 0,
            lastWallMs: Date.now(),
            segmentBytes: 0,
            segmentTs: 0,
            latestSnapshot: null,
            samples: [],
            stoppedByUser: false,
            notes: this.environmentNotes(preset, transport, audio)
        };
    }

    /** Records anything that would make the numbers misleading. */
    private environmentNotes(
        preset: PipelinePreset,
        transport: RtspTransport,
        audio: boolean
    ): string[] {
        const notes: string[] = [];
        if (transport === 'udp') {
            notes.push(
                'RTP transport is UDP, so packet loss on the network can show up as ' +
                    'decode errors rather than CPU cost.'
            );
        }
        if (!audio) {
            notes.push(
                'Audio was dropped. Some VS Code builds cannot decode camera audio, ' +
                    'which otherwise fails playback entirely.'
            );
        }
        if (preset.id === 'copy') {
            notes.push(
                'Stream copy does no decoding or encoding, so CPU here is the cost of ' +
                    'pulling the stream over the network only.'
            );
        }
        if (preset.id === 'gstreamer') {
            notes.push('GStreamer pipeline is video-only (no audio branch).');
        }
        return notes;
    }

    private wireSession(session: RunningSession, preset: PipelinePreset): void {
        const proc = session.proc;
        if (proc) {
            proc.stderr?.on('data', (chunk: Buffer) => {
                session.stderrTail = (session.stderrTail + chunk.toString()).slice(-4096);
                this.parseStderrStats(session);
            });

            proc.on('error', (err) => {
                this.onStatus?.(`Failed to start ${preset.label}: ${err.message}`, true);
                if (this.session === session) {
                    this.finish(session, -1);
                }
            });

            proc.on('close', (code) => {
                const wasCurrent = this.session === session;
                // A non-zero exit is a real failure; code 0 is a normal finish
                // (e.g. a recording that reached its duration).
                if (code !== 0 && !session.stoppedByUser && wasCurrent) {
                    const tail = session.stderrTail.trim();
                    this.onStatus?.(
                        `${preset.label} exited with code ${code}.${tail ? ' ' + tail : ''}`,
                        true
                    );
                }
                this.finish(session, code);
            });
        }

        session.metricsTimer = setInterval(() => this.sampleMetrics(session), 2000);
        session.metricsTimer.unref?.();
    }

    /** Tears the session down and resolves any pending recording promise. */
    private finish(session: RunningSession, code: number | null): void {
        this.cleanup(session);
        if (session.mode === 'recording') {
            this.finishRecording(session, code);
        }
    }

    private finishRecording(session: RunningSession, code: number | null): void {
        const resolve = this.recordingDone;
        const reject = this.recordingFail;
        this.recordingDone = null;
        this.recordingFail = null;

        if (session.outputPath) {
            try {
                session.outputBytes = fs.statSync(session.outputPath).size;
            } catch {
                session.notes.push('The output file could not be read, so no file was written.');
            }
        }

        // A pipeline that failed before writing anything must not be reported as
        // a success: it would fill the comparison with zeros that look like a
        // very cheap (but useless) pipeline.
        const failedOnItsOwn = code !== null && code !== 0 && !session.stoppedByUser;
        if (failedOnItsOwn && !session.outputBytes) {
            reject?.(new Error(describePipelineFailure(session, code)));
            return;
        }
        if (failedOnItsOwn) {
            session.notes.push(`Pipeline exited with code ${code}.`);
        }
        if (!session.samples.length) {
            session.notes.push('No compute samples were collected — the pipeline stopped immediately.');
        }

        resolve?.(this.buildReport(session));
    }

    /** Summarises a finished session's samples into a report. */
    public buildReport(session: RunningSession): ComputeReport {
        // The first sample always contains process startup, which is not
        // representative of steady-state cost.
        const samples = session.samples.length > 2 ? session.samples.slice(1) : session.samples;
        const column = (pick: (s: MetricsSnapshot) => number | null): MetricStats =>
            statsOf(samples.map(pick));

        const endedAtMs = Date.now();

        return {
            mode: session.mode,
            presetId: session.presetId,
            presetLabel: session.presetLabel,
            backend: session.backend,
            sourceUrl: redactUrl(session.inputUrl),
            transport: session.transport,
            audio: session.audio,
            startedAt: new Date(session.startedAtMs).toISOString(),
            endedAt: new Date(endedAtMs).toISOString(),
            durationSec: (endedAtMs - session.startedAtMs) / 1000,
            sampleCount: samples.length,
            cpuPercent: column((s) => s.cpuPercent),
            ramMB: column((s) => s.ramMB),
            commitMB: column((s) => s.commitMB),
            gpuPercent: column((s) => s.gpuPercent),
            vramMB: column((s) => s.vramMB),
            fps: column((s) => s.fps),
            bitrateKbps: column((s) => s.bitrateKbps),
            speed: column((s) => s.speed),
            outputPath: session.outputPath,
            outputBytes: session.outputBytes,
            notes: [...session.notes]
        };
    }

    /** Report for whatever session is running, without stopping it. */
    public currentReport(): ComputeReport | null {
        return this.session ? this.buildReport(this.session) : null;
    }

    /** Most recent metrics sample of the running session. */
    public currentSnapshot(): MetricsSnapshot | null {
        return this.session?.latestSnapshot ?? null;
    }

    /** Seconds since the running session started, or 0 when idle. */
    public sessionElapsedSeconds(): number {
        return this.session ? (Date.now() - this.session.startedAtMs) / 1000 : 0;
    }

    /**
     * Camera URL of the running session, credentials included.
     *
     * Server-side use only — it must never be sent to the page, which is why
     * the page can ask the extension to re-probe a camera it already knows.
     */
    public get activeInputUrl(): string | null {
        return this.session?.inputUrl ?? null;
    }

    private async requireFfmpeg(): Promise<string> {
        if (this.ffmpegPath) {
            return this.ffmpegPath;
        }
        const found = await ensureFfmpeg('to run the Live Stream Lab pipelines');
        if (!found) {
            throw new Error(
                'FFmpeg is required for this pipeline and no installed copy was found.'
            );
        }
        this.ffmpegPath = found;
        return found;
    }

    private cleanup(session: RunningSession): void {
        if (session.metricsTimer) {
            clearInterval(session.metricsTimer);
            session.metricsTimer = null;
        }

        // The relay must go down before its config is deleted.
        try {
            session.relay?.stop();
        } catch {
            // already gone
        }

        for (const proc of [session.proc, ...session.helpers]) {
            if (!proc || proc.exitCode !== null || !proc.pid) {
                continue;
            }
            try {
                if (process.platform === 'win32') {
                    spawn('taskkill.exe', ['/pid', String(proc.pid), '/T', '/F'], {
                        windowsHide: true
                    });
                } else {
                    proc.kill('SIGKILL');
                }
            } catch {
                // already gone
            }
        }

        try {
            session.server?.close();
        } catch {
            // ignore
        }
        try {
            // Only ever delete our own scratch directory — never the folder the
            // user chose to record into.
            if (path.basename(session.workDir).startsWith('omni-live-')) {
                fs.rmSync(session.workDir, { recursive: true, force: true });
            }
        } catch {
            // ignore
        }
        if (this.session === session) {
            this.session = null;
        }
    }

    /** Parses FFmpeg's periodic stats line from the stderr tail. */
    private parseStderrStats(session: RunningSession): void {
        const regex = /frame=\s*\d+\s+fps=\s*([\d.]+).*?bitrate=\s*(\S+).*?speed=\s*([\d.]+)x/g;
        let match: RegExpExecArray | null;
        let last: RegExpExecArray | null = null;
        while ((match = regex.exec(session.stderrTail)) !== null) {
            last = match;
        }
        if (!last) {
            return;
        }
        const fps = parseFloat(last[1]);
        if (Number.isFinite(fps) && fps > 0) {
            session.progress.fps = fps;
        }
        if (last[2] !== 'N/A') {
            const bitrate = parseFloat(last[2]);
            if (Number.isFinite(bitrate) && bitrate > 0) {
                session.progress.bitrateKbps = bitrate;
            }
        }
        const speed = parseFloat(last[3]);
        if (Number.isFinite(speed) && speed > 0) {
            session.progress.speed = speed;
        }
    }

    private async sampleMetrics(session: RunningSession): Promise<void> {
        // Metrics are best-effort: a sampling failure must never take down the
        // extension host, so the whole body is guarded.
        try {
            await this.collectMetrics(session);
        } catch {
            // skip this sample
        }
    }

    private async collectMetrics(session: RunningSession): Promise<void> {
        const now = Date.now();
        let cpuPercent = 0;
        let ramMB = 0;
        let commitMB = 0;

        const processStats = await readProcessStats(session.pids);
        if (processStats) {
            const dt = (now - session.lastWallMs) / 1000;
            cpuPercent = dt > 0 ? Math.max(0, ((processStats.cpuSeconds - session.lastCpuSeconds) / dt) * 100) : 0;
            ramMB = processStats.ramMB;
            commitMB = processStats.commitMB;
            session.lastCpuSeconds = processStats.cpuSeconds;
            session.lastWallMs = now;
        }

        let gpuPercent: number | null = null;
        let vramMB: number | null = null;
        const gpu = await readNvidiaGpu();
        if (gpu) {
            gpuPercent = gpu.utilization;
            vramMB = gpu.memoryUsedMB;
        }

        let sharedMB: number | null = null;
        if (process.platform === 'linux') {
            sharedMB = readShmUsageMB();
        }

        // FFmpeg reports bitrate=N/A for HLS output; compute it from the
        // actual growth of the segment files instead.
        const computedBitrate = measureSegmentBitrate(session);

        const snapshot: MetricsSnapshot = {
            cpuPercent: round1(cpuPercent),
            ramMB: round1(ramMB),
            commitMB: round1(commitMB),
            gpuPercent,
            vramMB,
            sharedMB,
            fps: session.progress.fps,
            bitrateKbps:
                session.progress.bitrateKbps !== null
                    ? session.progress.bitrateKbps
                    : computedBitrate,
            speed: session.progress.speed,
            ts: now
        };
        session.latestSnapshot = snapshot;
        session.samples.push(snapshot);
        if (session.samples.length > 600) {
            session.samples.shift();
        }
        this.onMetrics?.(session.presetId, snapshot);
    }
}

// ---- helpers ---------------------------------------------------------------

async function detectBinary(command: string, args: string[]): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        execFile(command, args, { windowsHide: true, timeout: 5000 }, (err) => {
            resolve(!err);
        });
    });
}

function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address() as net.AddressInfo;
            server.close(() => resolve(address.port));
        });
    });
}

interface ProcessStats {
    cpuSeconds: number;
    ramMB: number;
    commitMB: number;
}

async function readProcessStats(pids: number[]): Promise<ProcessStats | null> {
    const live = pids.filter((pid) => pid > 0);
    if (!live.length) {
        return null;
    }

    if (process.platform === 'win32') {
        // Get-Process takes the whole list and skips any that already exited.
        // The call is wrapped because PowerShell exits non-zero when a pid has
        // vanished, which must not be treated as a failure.
        const command =
            `$ids = @(${live.join(',')}); ` +
            `$p = Get-Process -Id $ids -ErrorAction SilentlyContinue; ` +
            `if ($p) { [Math]::Round((($p | Measure-Object -Property CPU -Sum).Sum),4).ToString() + '|' + ` +
            `(($p | Measure-Object -Property WorkingSet64 -Sum).Sum) + '|' + ` +
            `(($p | Measure-Object -Property PrivateMemorySize64 -Sum).Sum) }`;

        let out = '';
        try {
            out = await execFileOut('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
        } catch {
            return null;
        }
        const line = out.trim().split(/\r?\n/)[0]?.trim();
        if (line && line.includes('|')) {
            const parts = line.split('|');
            const ram = Number(parts[1]);
            const commit = Number(parts[2]);
            if (!Number.isFinite(ram)) {
                return null;
            }
            return {
                cpuSeconds: parseFloat(parts[0]) || 0,
                ramMB: ram / 1048576,
                commitMB: Number.isFinite(commit) ? commit / 1048576 : 0
            };
        }
        return null;
    }

    // Linux: parse /proc/<pid>/stat for each process and sum.
    let cpuSeconds = 0;
    let ramMB = 0;
    let found = false;
    for (const pid of live) {
        try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            const parts = stat.slice(stat.lastIndexOf(')') + 2).trim().split(' ');
            const utime = Number(parts[11]); // jiffies after the comm field
            const stime = Number(parts[12]);
            const rssPages = Number(parts[21]);
            cpuSeconds += (utime + stime) / 100; // typical USER_HZ
            ramMB += (rssPages * 4096) / 1048576; // typical page size
            found = true;
        } catch {
            // process already gone
        }
    }
    return found ? { cpuSeconds, ramMB, commitMB: 0 } : null;
}

async function readNvidiaGpu(): Promise<{ utilization: number; memoryUsedMB: number } | null> {
    try {
        const out = await execFileOut('nvidia-smi', [
            '--query-gpu=utilization.gpu,memory.used',
            '--format=csv,noheader,nounits'
        ]);
        const first = out.trim().split(/\r?\n/)[0];
        const match = first?.match(/(\d+)\s*,\s*(\d+)/);
        if (match) {
            return { utilization: Number(match[1]), memoryUsedMB: Number(match[2]) };
        }
    } catch {
        // no GPU / driver unavailable
    }
    return null;
}

function readShmUsageMB(): number | null {
    try {
        const statfs = (fs as unknown as {
            statfsSync?: (p: string) => { blocks: number; bfree: number; bsize: number };
        }).statfsSync;
        if (!statfs) {
            return null;
        }
        const stat = statfs('/dev/shm');
        return round1(((stat.blocks - stat.bfree) * stat.bsize) / 1048576);
    } catch {
        return null;
    }
}

function execFileOut(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(command, args, { windowsHide: true, timeout: 5000 }, (err, stdout) => {
            if (err) {
                reject(err);
            } else {
                resolve(String(stdout ?? ''));
            }
        });
    });
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

/** Lines that state a root cause rather than restating that something failed. */
const ROOT_CAUSE = /not support|unsupported|not found|no such|invalid|requires|minimum|permission|refused|timed out|cannot|unable|missing|no device|not available/i;
/** FFmpeg's generic trailers, which say nothing about why. */
const GENERIC_TAIL = /^\s*(conversion failed!?|task finished with error|error while opening encoder|terminating thread|could not open encoder)/i;

/**
 * Picks the most informative line out of FFmpeg's stderr so a failed pipeline
 * reports something actionable (e.g. the NVENC driver requirement) instead of
 * a wall of log output.
 */
function describePipelineFailure(session: RunningSession, code: number | null): string {
    const lines = session.stderrTail
        .split(/\r?\n/)
        .map((line) => line.replace(/^\[[^\]]*\]\s*/, '').replace(/\[[^\]]*\]\s*$/, '').trim())
        .filter((line) => line.length > 0);

    const interesting = lines.filter((line) =>
        /error|fail|not support|invalid|unable|no such|missing|unsupported/i.test(line)
    );
    const rootCauses = interesting.filter(
        (line) => ROOT_CAUSE.test(line) && !GENERIC_TAIL.test(line)
    );
    const best =
        rootCauses[rootCauses.length - 1] ??
        interesting[interesting.length - 1] ??
        '';

    if (best) {
        return best.length > 200 ? best.slice(0, 200) + '…' : best;
    }
    return `${session.presetLabel} exited with code ${code} without producing any output.`;
}

/** Mean/peak/low of a metric, ignoring samples where it was unavailable. */function statsOf(values: (number | null)[]): MetricStats {
    const usable = values.filter((v): v is number => v !== null && Number.isFinite(v));
    if (!usable.length) {
        return { avg: null, peak: null, low: null };
    }
    const sum = usable.reduce((total, value) => total + value, 0);
    return {
        avg: round1(sum / usable.length),
        peak: round1(Math.max(...usable)),
        low: round1(Math.min(...usable))
    };
}

/** Measures output bitrate in kbps from the growth of HLS segment files. */
function measureSegmentBitrate(session: RunningSession): number | null {
    try {
        const files = fs.readdirSync(session.workDir).filter((f) => f.endsWith('.ts'));
        let total = 0;
        for (const file of files) {
            total += fs.statSync(path.join(session.workDir, file)).size;
        }
        const nowMs = Date.now();
        const deltaSeconds = (nowMs - session.segmentTs) / 1000;
        let bitrate: number | null = null;
        if (session.segmentTs > 0 && deltaSeconds >= 0.5) {
            const deltaBytes = total - session.segmentBytes;
            if (deltaBytes > 0) {
                bitrate = round1((deltaBytes * 8) / 1000 / deltaSeconds);
            }
        }
        session.segmentBytes = total;
        session.segmentTs = nowMs;
        return bitrate;
    } catch {
        return null;
    }
}

/** Averages collected samples; the first sample is dropped (startup spike). */
function averageSamples(samples: MetricsSnapshot[]): MetricsSnapshot | null {
    if (!samples.length) {
        return null;
    }
    const usable = samples.length > 1 ? samples.slice(1) : samples;
    const last = samples[samples.length - 1];
    const mean = (values: number[]) =>
        values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
    const fpsValues = usable
        .map((s) => s.fps)
        .filter((v): v is number => v !== null && v > 0);
    return {
        cpuPercent: round1(mean(usable.map((s) => s.cpuPercent))),
        ramMB: round1(mean(usable.map((s) => s.ramMB))),
        commitMB: round1(mean(usable.map((s) => s.commitMB))),
        gpuPercent: last.gpuPercent,
        vramMB: last.vramMB,
        sharedMB: last.sharedMB,
        fps: fpsValues.length ? round1(Math.max(...fpsValues)) : null,
        bitrateKbps: last.bitrateKbps,
        speed: last.speed,
        ts: last.ts
    };
}
