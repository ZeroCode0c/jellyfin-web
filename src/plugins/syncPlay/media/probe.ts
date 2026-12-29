import { MSE_MP4_VIDEO, TRANSCODABLE_AUDIO, mp4CodecString, webmCodecString } from './codecs';
import { blobReader } from './sniff/bytes';
import { sniffMatroska } from './sniff/ebml';
import { sniffMagic } from './sniff/magic';
import { sniffMp4 } from './sniff/mp4';
export type { LocalFileReport } from './types';
import type {
    ContainerKind, LocalFileReport, MediaCapabilities, MsePlan, Playability, RehearsalFailure, TrackInfo
} from './types';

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
    /** Every route worth trying, best first; the dry run picks among them. */
    plans?: MsePlan[];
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
    return { ...msePlans(video, audio, caps), mimeType };
}

function playsNatively(container: ContainerKind, mimeType: string, caps: MediaCapabilities): boolean {
    const answer = caps.canPlayType(mimeType);
    // Matroska answers are unreliable ("maybe" for anything); only trust "probably" there.
    return container === 'matroska' ? answer === 'probably' : answer !== '';
}

/**
 * Every MediaSource route this browser might take, best first.
 *
 * Only the browser's own answers are consulted here: whether it can decode the codec once the file
 * is in MP4. Whether ffmpeg can actually produce that MP4 is not guessed at — that is what the dry
 * run in {@link ./rehearse} is for, and why copying the audio is offered whenever the browser says
 * it could decode it, rather than only for a hardcoded set of codecs.
 */
function msePlans(video: TrackInfo | null, audio: TrackInfo | null, caps: MediaCapabilities): Omit<PlayabilityDecision, 'mimeType'> {
    if (!video) {
        return { playable: 'unsupported', reason: 'Audio-only files are only supported when the browser plays them natively' };
    }
    if (!MSE_MP4_VIDEO.has(video.codec)) {
        return { playable: 'unsupported', reason: `Video codec ${video.codec} cannot be played by browsers` };
    }
    // The file's own codec string is the only one worth asking about. Falling back to a generic
    // one when the browser refuses this one asks "can you play some H.264?", which it always can:
    // a 10-bit file (avc1.6e…) then sails past the check on the strength of an 8-bit answer and
    // dies later, in a room somebody has already joined.
    const vStr = video.codecString ?? mp4CodecString(video.codec);
    if (!vStr || !caps.isTypeSupported(`video/mp4; codecs="${vStr}"`)) {
        return { playable: 'unsupported', reason: `This browser cannot decode ${video.codec} video (${vStr ?? '?'})` };
    }
    if (!audio) return { playable: 'remux', plans: [{ playable: 'remux' }] };

    const plans: MsePlan[] = [];
    const aStr = audio.codecString ?? mp4CodecString(audio.codec);
    if (aStr && caps.isTypeSupported(`video/mp4; codecs="${vStr},${aStr}"`)) plans.push({ playable: 'remux' });
    if (TRANSCODABLE_AUDIO.has(audio.codec)) {
        if (caps.isTypeSupported(`video/mp4; codecs="${vStr},mp4a.40.2"`)) {
            plans.push({ playable: 'remux-audio', targetAudioCodec: 'aac' });
        }
        if (caps.isTypeSupported(`video/mp4; codecs="${vStr},opus"`)) {
            plans.push({ playable: 'remux-audio', targetAudioCodec: 'opus' });
        }
    }
    if (!plans.length) {
        return {
            playable: 'unsupported',
            reason: TRANSCODABLE_AUDIO.has(audio.codec) ?
                'This browser supports neither AAC nor Opus audio over MediaSource' :
                `Audio codec ${audio.codec} cannot be converted`
        };
    }
    return { ...plans[0], plans };
}

export interface ProbeOptions {
    capabilities?: MediaCapabilities;
    /** Use ffprobe (ffmpeg.wasm, lazily loaded) for containers the sniffer does not parse. Default true. */
    deepProbe?: boolean;
    /**
     * Convert a second of the file for real and feed it to a throwaway SourceBuffer, so the verdict
     * is measured instead of predicted. Default: on wherever there is a MediaSource to measure with.
     */
    rehearse?: boolean;
    /** Injectable dry run, for tests. */
    rehearseWith?: (file: File, report: LocalFileReport, plan: MsePlan) => Promise<RehearsalFailure | null>;
}

/** Why none of the routes survived, in the user's terms. */
function describeFailures(failures: RehearsalFailure[]): string {
    const first = failures[0];
    if (!first) return 'This browser cannot play this file';
    const engine = first.stage === 'ffmpeg' ? 'the converter' : 'the browser';
    return `${engine} refused it (${first.reason})`;
}

/**
 * Walks the routes in order, keeping the first that survives a real conversion.
 *
 * A route that fails is a step down, not a dead end: copying the audio gives way to converting it,
 * and only when every route has actually been tried and failed is the file called unplayable — at
 * which point the room still offers the server's own stream.
 */
async function walkTheLadder(file: File, report: LocalFileReport, options: ProbeOptions): Promise<LocalFileReport> {
    const plans = report.plans ?? [];
    if (!plans.length) return report;
    const run = options.rehearseWith ?? (await import('./rehearse')).rehearse;
    const rehearsals: RehearsalFailure[] = [];
    for (const plan of plans) {
        const failure = await run(file, report, plan);
        if (!failure) {
            return {
                ...report,
                playable: plan.playable,
                targetAudioCodec: plan.targetAudioCodec,
                reason: undefined,
                rehearsals
            };
        }
        // Worth saying out loud: this is the only place that knows which engine refused what, and
        // the next odd file will be diagnosed from this line instead of from a bug report.
        const route = plan.playable === 'remux' ? 'copying the audio' : `converting the audio to ${plan.targetAudioCodec}`;
        const engine = failure.stage === 'ffmpeg' ? 'the converter' : 'this browser';
        console.debug(`[SyncPlay] ${engine} rejected ${route}: ${failure.reason}`);
        rehearsals.push(failure);
    }
    return { ...report, playable: 'unsupported', reason: describeFailures(rehearsals), rehearsals };
}

function shouldRehearse(options: ProbeOptions): boolean {
    if (options.rehearse !== undefined) return options.rehearse;
    if (options.rehearseWith) return true;
    // Nothing to measure against: keep the browser's own prediction rather than half a measurement.
    return options.deepProbe !== false && getMediaSourceClass() !== null;
}

function buildReport(
    container: ContainerKind, tracks: TrackInfo[], durationMs: number | null, caps: MediaCapabilities,
    probedWith: LocalFileReport['probedWith'], startS = 0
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
        probedWith,
        startS,
        plans: decision.plans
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
        return buildReport(kind, parsed.tracks, parsed.durationMs, caps, 'ffprobe', parsed.startS);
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
        if (mkv && mkv.tracks.length) return rehearsed(buildReport(mkv.container, mkv.tracks, mkv.durationMs, caps, 'sniffer'), file, options);
    } else if (magic === 'mp4') {
        const mp4 = await sniffMp4(reader);
        if (mp4 && mp4.tracks.length) return rehearsed(buildReport(mp4.container, mp4.tracks, mp4.durationMs, caps, 'sniffer'), file, options);
    }
    if (options.deepProbe === false) {
        return unsupported(magic, magic === 'unknown' ? 'Unrecognised file format' : `Cannot read ${magic} files without ffmpeg`);
    }
    try {
        return await rehearsed(await ffprobeReport(file, magic, caps), file, options);
    } catch (e) {
        return unsupported(magic, `Could not analyse file: ${e instanceof Error ? e.message : String(e)}`);
    }
}

/** Puts the report through the dry run, when there is anything to measure. */
async function rehearsed(report: LocalFileReport, file: File, options: ProbeOptions): Promise<LocalFileReport> {
    if (report.playable === 'native' || report.playable === 'unsupported') return report;
    if (!shouldRehearse(options)) return report;
    return walkTheLadder(file, report, options);
}
