"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolutionLabel = resolutionLabel;
exports.videoMetadataLabel = videoMetadataLabel;
exports.probeFile = probeFile;
exports.probeStream = probeStream;
const fs = __importStar(require("fs"));
const child_process_1 = require("child_process");
const ffmpeg_1 = require("./ffmpeg");
function resolutionLabel(video) {
    return video ? `${video.width}x${video.height}` : '—';
}
function videoMetadataLabel(video) {
    if (!video) {
        return '—';
    }
    const parts = [video.codec.toUpperCase()];
    if (video.profile) {
        parts.push(video.profile);
    }
    if (video.width >= 3840) {
        parts.push('4K');
    }
    else if (video.width >= 2560) {
        parts.push('QHD');
    }
    else if (video.width >= 1920) {
        parts.push('FHD');
    }
    else if (video.width >= 1280) {
        parts.push('HD');
    }
    return parts.join(' · ');
}
function toNumber(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}
function parseFps(value) {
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
async function probeFile(filePath, timeoutMs = 20000) {
    const ffmpeg = (await (0, ffmpeg_1.findFfmpeg)()) ?? (await (0, ffmpeg_1.ensureFfmpeg)('to inspect a recording'));
    if (!ffmpeg) {
        throw new Error('FFmpeg (with ffprobe) is required to inspect a recording.');
    }
    const ffprobe = (0, ffmpeg_1.ffprobePath)(ffmpeg);
    if (!fs.existsSync(ffprobe)) {
        throw new Error(`ffprobe was not found next to ${ffmpeg}.`);
    }
    const started = Date.now();
    const stdout = await new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(ffprobe, [
            '-hide_banner',
            '-loglevel', 'error',
            '-show_streams',
            '-show_format',
            '-print_format', 'json',
            filePath
        ], { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
            if (out && out.trim().startsWith('{')) {
                resolve(String(out));
                return;
            }
            reject(err instanceof Error ? err : new Error('ffprobe failed'));
        });
    });
    const specs = parseProbeJson(stdout, started);
    if (!specs.video) {
        throw new Error('No video stream was found in the recording.');
    }
    return specs;
}
/** Probes a live stream for its codec, resolution and frame rate. */
async function probeStream(url, transport = 'tcp', timeoutMs = 25000) {
    const ffmpeg = (await (0, ffmpeg_1.ensureFfmpeg)('to inspect the stream')) ?? (await (0, ffmpeg_1.findFfmpeg)());
    if (!ffmpeg) {
        throw new Error('FFmpeg (with ffprobe) is required to inspect a stream.');
    }
    const ffprobe = (0, ffmpeg_1.ffprobePath)(ffmpeg);
    if (!fs.existsSync(ffprobe)) {
        throw new Error(`ffprobe was not found next to ${ffmpeg}.`);
    }
    const started = Date.now();
    const stdout = await new Promise((resolve, reject) => {
        (0, child_process_1.execFile)(ffprobe, [
            '-hide_banner',
            '-loglevel', 'error',
            '-rtsp_transport', transport,
            '-show_streams',
            '-show_format',
            '-print_format', 'json',
            '-i', url
        ], { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
            // ffprobe writes valid JSON even when it exits non-zero for a
            // partially readable stream, so prefer usable output.
            if (out && out.trim().startsWith('{')) {
                resolve(String(out));
                return;
            }
            reject(err instanceof Error
                ? new Error(`Could not reach the stream: ${err.message}`)
                : new Error('Could not reach the stream.'));
        });
    });
    const specs = parseProbeJson(stdout, started);
    if (!specs.video) {
        throw new Error('No video stream was found. Check the camera URL, stream path, and username/password.');
    }
    return specs;
}
function parseProbeJson(stdout, started) {
    const parsed = JSON.parse(stdout);
    const streams = parsed.streams ?? [];
    const rawVideo = streams.find((s) => s.codec_type === 'video');
    const rawAudio = streams.find((s) => s.codec_type === 'audio');
    const video = rawVideo
        ? {
            codec: String(rawVideo.codec_name ?? 'unknown'),
            profile: rawVideo.profile ? String(rawVideo.profile) : undefined,
            width: toNumber(rawVideo.width) ?? 0,
            height: toNumber(rawVideo.height) ?? 0,
            fps: parseFps(rawVideo.avg_frame_rate) ?? parseFps(rawVideo.r_frame_rate),
            pixFmt: rawVideo.pix_fmt ? String(rawVideo.pix_fmt) : undefined,
            level: toNumber(rawVideo.level) ?? undefined,
            bitrateKbps: toNumber(rawVideo.bit_rate) !== null
                ? Math.round(toNumber(rawVideo.bit_rate) / 1000)
                : null
        }
        : null;
    const audio = rawAudio
        ? {
            codec: String(rawAudio.codec_name ?? 'unknown'),
            sampleRate: toNumber(rawAudio.sample_rate),
            channels: toNumber(rawAudio.channels),
            bitrateKbps: toNumber(rawAudio.bit_rate) !== null
                ? Math.round(toNumber(rawAudio.bit_rate) / 1000)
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
//# sourceMappingURL=probe.js.map