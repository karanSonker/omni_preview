import * as fs from 'fs';
import * as path from 'path';

/**
 * Compute reports.
 *
 * Every capture (live preview or timed recording) samples the pipeline process
 * and, when it stops, is summarised into a report: average and peak CPU, RAM,
 * commit, GPU, VRAM, output frame rate and bitrate. The report is written as
 * Markdown (to read) and JSON (to diff runs or feed a dashboard).
 */

export interface MetricStats {
    avg: number | null;
    peak: number | null;
    low: number | null;
}

export type CaptureMode = 'live' | 'recording';

export interface ComputeReport {
    mode: CaptureMode;
    presetId: string;
    presetLabel: string;
    backend: string;
    /** Camera URL with any credentials removed. */
    sourceUrl: string;
    transport: string;
    audio: boolean;
    startedAt: string;
    endedAt: string;
    durationSec: number;
    sampleCount: number;
    cpuPercent: MetricStats;
    ramMB: MetricStats;
    commitMB: MetricStats;
    gpuPercent: MetricStats;
    vramMB: MetricStats;
    fps: MetricStats;
    bitrateKbps: MetricStats;
    speed: MetricStats;
    /** Recording only. */
    outputPath?: string;
    outputBytes?: number;
    /** Everything that could skew the numbers, so a report is self-describing. */
    notes: string[];
}

/** Removes userinfo from a URL so reports never contain a camera password. */
export function redactUrl(url: string): string {
    return url.replace(/\/\/[^@/]*@/, '//');
}

export function formatBytes(bytes: number | undefined): string {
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

function cell(stats: MetricStats, unit = '', digits = 1): string {
    if (stats.avg === null) {
        return '—';
    }
    const fmt = (value: number | null) =>
        value === null ? '—' : value.toFixed(digits).replace(/\.0+$/, '');
    return `${fmt(stats.avg)}${unit} (peak ${fmt(stats.peak)}${unit})`;
}

function plain(stats: MetricStats, digits = 1): string {
    return stats.avg === null ? '—' : stats.avg.toFixed(digits);
}

export function reportToMarkdown(report: ComputeReport): string {
    const title = report.mode === 'live' ? 'Live Stream' : 'Recording';
    const lines: string[] = [];

    lines.push(`# Compute report — ${report.presetLabel}`);
    lines.push('');
    lines.push(`**Mode:** ${title} &nbsp;·&nbsp; **Generated:** ${report.endedAt}`);
    lines.push('');

    lines.push('## Capture');
    lines.push('');
    lines.push('| Setting | Value |');
    lines.push('| --- | --- |');
    lines.push(`| Camera | \`${report.sourceUrl}\` |`);
    lines.push(`| Pipeline | ${report.presetLabel} (\`${report.presetId}\`, ${report.backend}) |`);
    lines.push(`| Transport | ${report.transport.toUpperCase()} |`);
    lines.push(`| Audio | ${report.audio ? 'included' : 'dropped'} |`);
    lines.push(`| Started | ${report.startedAt} |`);
    lines.push(`| Duration | ${report.durationSec.toFixed(1)} s |`);
    lines.push(`| Samples | ${report.sampleCount} |`);
    if (report.outputPath) {
        lines.push(`| Output | \`${report.outputPath}\` (${formatBytes(report.outputBytes)}) |`);
    }
    lines.push('');

    lines.push('## Compute');
    lines.push('');
    lines.push('| Metric | Average (peak) |');
    lines.push('| --- | --- |');
    lines.push(`| CPU (per core) | ${cell(report.cpuPercent, '%')} |`);
    lines.push(`| CPU (of all cores) | ${cell(scale(report.cpuPercent, cpuShare()), '%')} |`);
    lines.push(`| RAM | ${cell(report.ramMB, ' MB')} |`);
    lines.push(`| Commit | ${cell(report.commitMB, ' MB')} |`);
    lines.push(`| GPU | ${cell(report.gpuPercent, '%', 0)} |`);
    lines.push(`| VRAM | ${cell(report.vramMB, ' MB', 0)} |`);
    lines.push(`| Output FPS | ${cell(report.fps, '', 1)} |`);
    lines.push(`| Bitrate | ${cell(report.bitrateKbps, ' kb/s', 0)} |`);
    lines.push(`| Encode speed | ${report.speed.avg === null ? '—' : report.speed.avg.toFixed(2) + '×'} |`);
    lines.push('');

    lines.push('## Reading this report');
    lines.push('');
    lines.push(
        `- **CPU (per core)** is the share of a *single* logical core. ` +
            `This machine reports ${cpuShare()} cores, so divide by ${cpuShare()} for total system load.`
    );
    lines.push(
        `- Values above 100% mean the pipeline used several threads, which is expected ` +
            `for software encoding.`
    );
    if (report.speed.avg !== null && report.speed.avg < 1) {
        lines.push(
            `- ⚠️ Average speed was **${report.speed.avg.toFixed(2)}×** — below real time. ` +
                `The pipeline cannot keep up with the camera and will drift.`
        );
    }
    lines.push('');

    if (report.notes.length) {
        lines.push('## Notes');
        lines.push('');
        for (const note of report.notes) {
            lines.push(`- ${note}`);
        }
        lines.push('');
    }

    lines.push('---');
    lines.push('');
    lines.push(
        `_Generated by Omni Media Preview. Average CPU: ${plain(report.cpuPercent)}% of one core; ` +
            `peak ${report.cpuPercent.peak === null ? '—' : report.cpuPercent.peak.toFixed(1)}%._`
    );
    lines.push('');

    return lines.join('\n');
}

function cpuShare(): number {
    try {
        const os = require('os') as typeof import('os');
        return os.cpus().length || 1;
    } catch {
        return 1;
    }
}

function scale(stats: MetricStats, divisor: number): MetricStats {
    const apply = (value: number | null) =>
        value === null ? null : Math.round((value / divisor) * 10) / 10;
    return { avg: apply(stats.avg), peak: apply(stats.peak), low: apply(stats.low) };
}

/** Writes `<base>.md` and `<base>.json` and returns their paths. */
export function writeReportFiles(
    report: ComputeReport,
    directory: string,
    baseName: string
): { markdownPath: string; jsonPath: string } {
    fs.mkdirSync(directory, { recursive: true });
    const markdownPath = path.join(directory, `${baseName}.md`);
    const jsonPath = path.join(directory, `${baseName}.json`);
    fs.writeFileSync(markdownPath, reportToMarkdown(report), 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    return { markdownPath, jsonPath };
}
