import * as fs from 'fs';
import { execFile } from 'child_process';
import { ensureFfmpeg, findFfmpeg, ffprobePath } from './ffmpeg';

/**
 * Stream inspection with ffprobe.
 *
 * Used to show the user what they actually connected to — codec, resolution,
 * frame rate, audio format — before any pipeline is started, and to fill the
 * "metadata" and "resolution" columns of a compute comparison.
 */

export interface VideoSpec {
    codec: string;
    profile?: string;
    width: number;
    height: number;
    fps: number | null;
    pixFmt?: string;
    level?: number;
    bitrateKbps: number | null;
}

export interface AudioSpec {
    codec: string;
    sampleRate: number | null;
    channels: number | null;
    bitrateKbps: number | null;
}

export interface StreamSpecs {
    video: VideoSpec | null;
    audio: AudioSpec | null;
    formatName: string;
    bitrateKbps: number | null;
    /** How long ffprobe took, useful to spot an unreachable camera. */
    probeMs: number;
}

export function resolutionLabel(video: VideoSpec | null): string {
    return video ? `${video.width}x${video.height}` : '—';
}

export function videoMetadataLabel(video: VideoSpec | null): string {
    if (!video) {
        return '—';
    }
    const parts = [video.codec.toUpperCase()];
    if (video.profile) {
        parts.push(video.profile);
    }
    if (video.width >= 3840) {
        parts.push('4K');
    } else if (video.width >= 2560) {
        parts.push('QHD');
    } else if (video.width >= 1920) {
        parts.push('FHD');
    } else if (video.width >= 1280) {
        parts.push('HD');
    }
    return parts.join(' · ');
}

function toNumber(value: unknown): number | null {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseFps(value: unknown): number | null {
    if (typeof value !== 'string' || !value.includes('/')) {
        return toNumber(value);
    }
    const [num, den] = value.split('/').map(Number);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) {
        return null;
    }
    const fps = num / den;
    return Number.isFinite(fps) ? Math.round(fps * 100) / 100 : null;
}

/** Probes a finished file so a comparison can show its true output format. */
export async function probeFile(filePath: string, timeoutMs = 20000): Promise<StreamSpecs> {
    const ffmpeg = (await findFfmpeg()) ?? (await ensureFfmpeg('to inspect a recording'));
    if (!ffmpeg) {
        throw new Error('FFmpeg (with ffprobe) is required to inspect a recording.');
    }
    const ffprobe = ffprobePath(ffmpeg);
    if (!fs.existsSync(ffprobe)) {
        throw new Error(`ffprobe was not found next to ${ffmpeg}.`);
    }

    const started = Date.now();
    const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
            ffprobe,
            [
                '-hide_banner',
                '-loglevel', 'error',
                '-show_streams',
                '-show_format',
                '-print_format', 'json',
                filePath
            ],
            { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
            (err, out) => {
                if (out && out.trim().startsWith('{')) {
                    resolve(String(out));
                    return;
                }
                reject(err instanceof Error ? err : new Error('ffprobe failed'));
            }
        );
    });

    const specs = parseProbeJson(stdout, started);
    if (!specs.video) {
        throw new Error('No video stream was found in the recording.');
    }
    return specs;
}

/** Probes a live stream for its codec, resolution and frame rate. */
export async function probeStream(
    url: string,
    transport: 'tcp' | 'udp' = 'tcp',
    timeoutMs = 25000
): Promise<StreamSpecs> {
    const ffmpeg = (await ensureFfmpeg('to inspect the stream')) ?? (await findFfmpeg());
    if (!ffmpeg) {
        throw new Error('FFmpeg (with ffprobe) is required to inspect a stream.');
    }
    const ffprobe = ffprobePath(ffmpeg);
    if (!fs.existsSync(ffprobe)) {
        throw new Error(`ffprobe was not found next to ${ffmpeg}.`);
    }

    const started = Date.now();
    const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
            ffprobe,
            [
                '-hide_banner',
                '-loglevel', 'error',
                '-rtsp_transport', transport,
                '-show_streams',
                '-show_format',
                '-print_format', 'json',
                '-i', url
            ],
            { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
            (err, out) => {
                // ffprobe writes valid JSON even when it exits non-zero for a
                // partially readable stream, so prefer usable output.
                if (out && out.trim().startsWith('{')) {
                    resolve(String(out));
                    return;
                }
                reject(
                    err instanceof Error
                        ? new Error(`Could not reach the stream: ${err.message}`)
                        : new Error('Could not reach the stream.')
                );
            }
        );
    });

    const specs = parseProbeJson(stdout, started);
    if (!specs.video) {
        throw new Error(
            'No video stream was found. Check the camera URL, stream path, and username/password.'
        );
    }
    return specs;
}

function parseProbeJson(stdout: string, started: number): StreamSpecs {
    const parsed = JSON.parse(stdout) as {
        streams?: Record<string, unknown>[];
        format?: Record<string, unknown>;
    };
    const streams = parsed.streams ?? [];
    const rawVideo = streams.find((s) => s.codec_type === 'video');
    const rawAudio = streams.find((s) => s.codec_type === 'audio');

    const video: VideoSpec | null = rawVideo
        ? {
            codec: String(rawVideo.codec_name ?? 'unknown'),
            profile: rawVideo.profile ? String(rawVideo.profile) : undefined,
            width: toNumber(rawVideo.width) ?? 0,
            height: toNumber(rawVideo.height) ?? 0,
            fps: parseFps(rawVideo.avg_frame_rate) ?? parseFps(rawVideo.r_frame_rate),
            pixFmt: rawVideo.pix_fmt ? String(rawVideo.pix_fmt) : undefined,
            level: toNumber(rawVideo.level) ?? undefined,
            bitrateKbps: toNumber(rawVideo.bit_rate) !== null
                ? Math.round((toNumber(rawVideo.bit_rate) as number) / 1000)
                : null
        }
        : null;

    const audio: AudioSpec | null = rawAudio
        ? {
            codec: String(rawAudio.codec_name ?? 'unknown'),
            sampleRate: toNumber(rawAudio.sample_rate),
            channels: toNumber(rawAudio.channels),
            bitrateKbps: toNumber(rawAudio.bit_rate) !== null
                ? Math.round((toNumber(rawAudio.bit_rate) as number) / 1000)
                : null
        }
        : null;

    const format = parsed.format ?? {};
    const formatBitrate = toNumber(format.bit_rate);

    return {
        video,
        audio,
        formatName: String(format.format_name ?? 'unknown'),
        bitrateKbps: formatBitrate !== null ? Math.round(formatBitrate / 1000) : null,
        probeMs: Date.now() - started
    };
}
