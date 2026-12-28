import { MSE_MP4_VIDEO, TRANSCODABLE_AUDIO, mp4CodecString, webmCodecString } from './codecs';
import { blobReader } from './sniff/bytes';
import { sniffMatroska } from './sniff/ebml';
import { sniffMagic } from './sniff/magic';
import { sniffMp4 } from './sniff/mp4';
export type { LocalFileReport } from './types';
import type { ContainerKind, LocalFileReport, MediaCapabilities, Playability, TrackInfo } from './types';

/** Audio codecs ffmpeg can stream-copy into fragmented MP4 (AC3/E-AC3 cannot with `empty_moov`). */
const MP4_COPYABLE_AUDIO = new Set(['aac', 'mp3', 'opus', 'flac']);

type MediaSourceCtor = { isTypeSupported(type: string): boolean };

/** `ManagedMediaSource` (iOS Safari 17+) or `MediaSource`, if any. */
export function getMediaSourceClass(): (MediaSourceCtor & (new () => MediaSource)) | null {
    if (typeof window === 'undefined') return null;
    const w = window as unknown as { ManagedMediaSource?: unknown; MediaSource?: unknown };
    const ctor = (w.MediaSource ?? w.ManagedMediaSource) as (MediaSourceCtor & (new () => MediaSource)) | undefined;
    return ctor && typeof ctor.isTypeSupported === 'function' ? ctor : null;
}

export function browserCapabilities(): MediaCapabilities {
    const video = typeof document !== 'undefined' ? document.createElement('video') : null;
    const ms = getMediaSourceClass();
    return {
        canPlayType: mime => (video ? video.canPlayType(mime) : '') as '' | 'maybe' | 'probably',
        isTypeSupported: mime => {
            try {
                return ms ? ms.isTypeSupported(mime) : false;
            } catch {
                return false;
            }
        }
    };
}

export function pickTrack(tracks: TrackInfo[], kind: 'video' | 'audio'): TrackInfo | null {
    const ofKind = tracks.filter(t => t.kind === kind);
    return ofKind.find(t => t.isDefault) ?? ofKind[0] ?? null;
}

function codecList(...codecs: Array<string | null | undefined>): string {
    return codecs.filter(Boolean).join(',');
}

/** MIME used for the native (`<video src=blob:>`) check, or null when the container has no native path. */
export function nativeMimeType(container: ContainerKind, video: TrackInfo | null, audio: TrackInfo | null): string | null {
    let type: string;
    let toCodec: (t: TrackInfo) => string | null;
    if (container === 'mp4' || container === 'mov') {
        type = 'video/mp4';
        toCodec = t => t.codecString;
    } else if (container === 'webm' || container === 'matroska') {
        type = container === 'webm' ? 'video/webm' : 'video/x-matroska';
        toCodec = t => webmCodecString(t.codec, t.codecString);
    } else {
        return null;
    }
    const v = video ? toCodec(video) : null;
    const a = audio ? toCodec(audio) : null;
    if ((video && !v) || (audio && !a)) return null;
    return `${type}; codecs="${codecList(v, a)}"`;
}

export interface PlayabilityDecision {
    playable: Playability;
    reason?: string;
    mimeType: string | null;
    targetAudioCodec?: 'aac' | 'opus';
}

/** Decides how the selected tracks can be played. Pure: all browser checks go through `caps`. */
export function decidePlayability(
    container: ContainerKind, video: TrackInfo | null, audio: TrackInfo | null, caps: MediaCapabilities
): PlayabilityDecision {
    if (!video && !audio) return { playable: 'unsupported', reason: 'No audio or video track found', mimeType: null };
    if (video?.codec === 'encrypted' || audio?.codec === 'encrypted') {
        return { playable: 'unsupported', reason: 'Encrypted (DRM) media', mimeType: null };
    }
    const mimeType = nativeMimeType(container, video, audio);
    if (mimeType && playsNatively(container, mimeType, caps)) return { playable: 'native', mimeType };
    return { ...mseDecision(video, audio, caps), mimeType };
}

function playsNatively(container: ContainerKind, mimeType: string, caps: MediaCapabilities): boolean {
    const answer = caps.canPlayType(mimeType);
    // Matroska answers are unreliable ("maybe" for anything); only trust "probably" there.
    return container === 'matroska' ? answer === 'probably' : answer !== '';
}

function mseDecision(video: TrackInfo | null, audio: TrackInfo | null, caps: MediaCapabilities): Omit<PlayabilityDecision, 'mimeType'> {
    if (!video) {
        return { playable: 'unsupported', reason: 'Audio-only files are only supported when the browser plays them natively' };
    }
    if (!MSE_MP4_VIDEO.has(video.codec)) {
        return { playable: 'unsupported', reason: `Video codec ${video.codec} cannot be played by browsers` };
    }
    const vCandidates = [video.codecString, mp4CodecString(video.codec)].filter((c): c is string => !!c);
    const vStr = vCandidates.find(c => caps.isTypeSupported(`video/mp4; codecs="${c}"`));
    if (!vStr) {
        return { playable: 'unsupported', reason: `This browser cannot decode ${video.codec} video (${vCandidates[0] ?? '?'})` };
    }
    if (!audio) return { playable: 'remux' };
    const aStr = audio.codecString ?? mp4CodecString(audio.codec);
    if (MP4_COPYABLE_AUDIO.has(audio.codec) && aStr && caps.isTypeSupported(`video/mp4; codecs="${vStr},${aStr}"`)) {
        return { playable: 'remux' };
    }
    if (!TRANSCODABLE_AUDIO.has(audio.codec)) {
        return { playable: 'unsupported', reason: `Audio codec ${audio.codec} cannot be converted` };
    }
    if (caps.isTypeSupported(`video/mp4; codecs="${vStr},mp4a.40.2"`)) {
        return { playable: 'remux-audio', targetAudioCodec: 'aac' };
    }
    if (caps.isTypeSupported(`video/mp4; codecs="${vStr},opus"`)) {
        return { playable: 'remux-audio', targetAudioCodec: 'opus' };
    }
    return { playable: 'unsupported', reason: 'This browser supports neither AAC nor Opus audio over MediaSource' };
}

export interface ProbeOptions {
    capabilities?: MediaCapabilities;
    /** Use ffprobe (ffmpeg.wasm, lazily loaded) for containers the sniffer does not parse. Default true. */
    deepProbe?: boolean;
}

function buildReport(
    container: ContainerKind, tracks: TrackInfo[], durationMs: number | null, caps: MediaCapabilities,
    probedWith: LocalFileReport['probedWith']
): LocalFileReport {
    const videoTrack = pickTrack(tracks, 'video');
    const audioTrack = pickTrack(tracks, 'audio');
    const decision = decidePlayability(container, videoTrack, audioTrack, caps);
    return {
        container,
        videoCodec: videoTrack?.codec ?? null,
        audioCodec: audioTrack?.codec ?? null,
        durationMs: durationMs !== null && durationMs > 0 ? Math.round(durationMs) : null,
        playable: decision.playable,
        reason: decision.reason,
        tracks,
        videoTrack,
        audioTrack,
        mimeType: decision.mimeType,
        targetAudioCodec: decision.targetAudioCodec,
        probedWith
    };
}

async function ffprobeReport(file: File, container: ContainerKind, caps: MediaCapabilities): Promise<LocalFileReport> {
    const [{ FfmpegClient }, { ffprobeJsonArgs }, fp] = await Promise.all([
        import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/FfmpegClient'),
        import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/args'),
        import('./ffprobeTracks')
    ]);
    const client = FfmpegClient.shared();
    const mount = await client.acquire(file);
    try {
        const res = await client.run('ffprobe', ffprobeJsonArgs(mount.path), [], 60000);
        const json = fp.parseFfprobeOutput(res.stdout);
        if (!json) throw new Error(res.stderr.slice(-3).join(' ') || 'ffprobe failed');
        const parsed = fp.tracksFromFfprobe(json);
        const kind = container === 'unknown' ? fp.containerFromFormatName(json.format?.format_name) : container;
        return buildReport(kind, parsed.tracks, parsed.durationMs, caps, 'ffprobe');
    } finally {
        mount.release();
    }
}

function unsupported(container: ContainerKind, reason: string): LocalFileReport {
    return {
        container, videoCodec: null, audioCodec: null, durationMs: null, playable: 'unsupported', reason,
        tracks: [], videoTrack: null, audioTrack: null, mimeType: null, probedWith: 'sniffer'
    };
}

/**
 * Probes a user-picked file: container sniffing (MP4/MOV, Matroska/WebM; ffprobe for the rest)
 * and a native / remux / remux-audio / unsupported decision for this browser. Reads only headers.
 */
export async function probeLocalFile(file: File, options: ProbeOptions = {}): Promise<LocalFileReport> {
    const caps = options.capabilities ?? browserCapabilities();
    const reader = blobReader(file);
    const head = await reader.read(0, 1024);
    const magic = sniffMagic(head);
    if (magic === 'matroska') {
        const mkv = await sniffMatroska(reader);
        if (mkv && mkv.tracks.length) return buildReport(mkv.container, mkv.tracks, mkv.durationMs, caps, 'sniffer');
    } else if (magic === 'mp4') {
        const mp4 = await sniffMp4(reader);
        if (mp4 && mp4.tracks.length) return buildReport(mp4.container, mp4.tracks, mp4.durationMs, caps, 'sniffer');
    }
    if (options.deepProbe === false) {
        return unsupported(magic, magic === 'unknown' ? 'Unrecognised file format' : `Cannot read ${magic} files without ffmpeg`);
    }
    try {
        return await ffprobeReport(file, magic, caps);
    } catch (e) {
        return unsupported(magic, `Could not analyse file: ${e instanceof Error ? e.message : String(e)}`);
    }
}
