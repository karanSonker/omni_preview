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
exports.redactUrl = redactUrl;
exports.formatBytes = formatBytes;
exports.reportToMarkdown = reportToMarkdown;
exports.writeReportFiles = writeReportFiles;
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
/** Removes userinfo from a URL so reports never contain a camera password. */
function redactUrl(url) {
    return url.replace(/\/\/[^@/]*@/, '//');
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
function cell(stats, unit = '', digits = 1) {
    if (stats.avg === null) {
        return '—';
    }
    const fmt = (value) => value === null ? '—' : value.toFixed(digits).replace(/\.0+$/, '');
    return `${fmt(stats.avg)}${unit} (peak ${fmt(stats.peak)}${unit})`;
}
function plain(stats, digits = 1) {
    return stats.avg === null ? '—' : stats.avg.toFixed(digits);
}
function reportToMarkdown(report) {
    const title = report.mode === 'live' ? 'Live Stream' : 'Recording';
    const lines = [];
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
    lines.push(`- **CPU (per core)** is the share of a *single* logical core. ` +
        `This machine reports ${cpuShare()} cores, so divide by ${cpuShare()} for total system load.`);
    lines.push(`- Values above 100% mean the pipeline used several threads, which is expected ` +
        `for software encoding.`);
    if (report.speed.avg !== null && report.speed.avg < 1) {
        lines.push(`- ⚠️ Average speed was **${report.speed.avg.toFixed(2)}×** — below real time. ` +
            `The pipeline cannot keep up with the camera and will drift.`);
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
    lines.push(`_Generated by Omni Media Preview. Average CPU: ${plain(report.cpuPercent)}% of one core; ` +
        `peak ${report.cpuPercent.peak === null ? '—' : report.cpuPercent.peak.toFixed(1)}%._`);
    lines.push('');
    return lines.join('\n');
}
function cpuShare() {
    try {
        const os = require('os');
        return os.cpus().length || 1;
    }
    catch {
        return 1;
    }
}
function scale(stats, divisor) {
    const apply = (value) => value === null ? null : Math.round((value / divisor) * 10) / 10;
    return { avg: apply(stats.avg), peak: apply(stats.peak), low: apply(stats.low) };
}
/** Writes `<base>.md` and `<base>.json` and returns their paths. */
function writeReportFiles(report, directory, baseName) {
    fs.mkdirSync(directory, { recursive: true });
    const markdownPath = path.join(directory, `${baseName}.md`);
    const jsonPath = path.join(directory, `${baseName}.json`);
    fs.writeFileSync(markdownPath, reportToMarkdown(report), 'utf8');
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
    return { markdownPath, jsonPath };
}
//# sourceMappingURL=report.js.map