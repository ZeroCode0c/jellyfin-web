import { hex2 } from './sniff/bytes';
import { mp4CodecString } from './codecs';
import type { ContainerKind, TrackInfo } from './types';

/* eslint-disable @typescript-eslint/naming-convention -- mirrors ffprobe's JSON keys */
/** Subset of `ffprobe -print_format json -show_format -show_streams`. */
export interface FfprobeJson {
    streams?: Array<{
        index: number;
        codec_type?: string;
        codec_name?: string;
        codec_tag_string?: string;
        profile?: string;
        level?: number;
        width?: number;
        height?: number;
        channels?: number;
        sample_rate?: string;
        disposition?: { default?: number };
        tags?: { language?: string };
    }>;
    format?: { format_name?: string; duration?: string; start_time?: string };
}
/* eslint-enable @typescript-eslint/naming-convention */

const H264_PROFILES: Record<string, string> = {
    'Baseline': '4200', 'Constrained Baseline': '42e0', 'Main': '4d00', 'Extended': '5800', 'High': '6400',
    'High 10': '6e00', 'High 4:2:2': '7a00', 'High 4:4:4 Predictive': 'f400'
};

const AAC_PROFILES: Record<string, number> = { 'LC': 2, 'HE-AAC': 5, 'HE-AACv2': 29, 'Main': 1, 'LTP': 4 };

function normalise(name: string): string {
    if (name.startsWith('pcm_')) return 'pcm';
    if (name === 'dca') return 'dts';
    if (name === 'mp3float') return 'mp3';
    return name;
}

function codecString(codec: string, profile: string | undefined, level: number | undefined): string | null {
    if (codec === 'h264') {
        const p = (profile && H264_PROFILES[profile]) || '6400';
        const l = level && level > 0 ? level : 40;
        return `avc1.${p}${hex2(l)}`;
    }
    if (codec === 'hevc') {
        const main10 = profile === 'Main 10';
        return `hvc1.${main10 ? 2 : 1}.${main10 ? 4 : 6}.L${level && level > 0 ? level : 120}.B0`;
    }
    if (codec === 'aac') return mp4CodecString('aac', (profile && AAC_PROFILES[profile]) || 2);
    return mp4CodecString(codec);
}

export function containerFromFormatName(name: string | undefined): ContainerKind {
    if (!name) return 'unknown';
    if (name.includes('matroska')) return 'matroska';
    if (name.includes('mp4') || name.includes('mov')) return 'mp4';
    if (name.includes('mpegts')) return 'mpegts';
    if (name.includes('avi')) return 'avi';
    if (name.includes('ogg')) return 'ogg';
    if (name.includes('flv')) return 'flv';
    return 'unknown';
}

export function tracksFromFfprobe(json: FfprobeJson): { tracks: TrackInfo[]; durationMs: number | null; startS: number } {
    const tracks: TrackInfo[] = [];
    let v = 0;
    let a = 0;
    for (const s of json.streams ?? []) {
        if (s.codec_type !== 'video' && s.codec_type !== 'audio') continue;
        // attached pictures (cover art) are reported as video streams
        if (s.codec_type === 'video' && ['mjpeg', 'png', 'bmp'].includes(s.codec_name ?? '')) continue;
        const codec = normalise(s.codec_name ?? 'unknown');
        tracks.push({
            kind: s.codec_type,
            ordinal: s.codec_type === 'video' ? v++ : a++,
            codec,
            codecString: codecString(codec, s.profile, s.level),
            sourceCodecId: s.codec_name ?? 'unknown',
            isDefault: (s.disposition?.default ?? 1) === 1,
            language: s.tags?.language,
            width: s.width,
            height: s.height,
            channels: s.channels,
            sampleRate: s.sample_rate ? Number(s.sample_rate) : undefined
        });
    }
    const d = Number(json.format?.duration);
    const st = Number(json.format?.start_time);
    return { tracks, durationMs: Number.isFinite(d) && d > 0 ? d * 1000 : null, startS: Number.isFinite(st) ? st : 0 };
}

/** Parses ffprobe stdout lines (JSON). */
export function parseFfprobeOutput(stdout: string[]): FfprobeJson | null {
    try {
        return JSON.parse(stdout.join('\n')) as FfprobeJson;
    } catch {
        return null;
    }
}
