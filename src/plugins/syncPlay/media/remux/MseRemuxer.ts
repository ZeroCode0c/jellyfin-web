import { chunkTimestampOffset, ffprobeJsonArgs, remuxChunkArgs, type AudioTarget } from '../ffmpeg/args';
import { FfmpegClient, FfmpegError } from '../ffmpeg/FfmpegClient';
import { parseFfprobeOutput, tracksFromFfprobe } from '../ffprobeTracks';
import { getMediaSourceClass } from '../probe';
import { initSegmentCodecs } from '../sniff/mp4';
import type { LocalFileReport, PreparedMedia, PreparedMode } from '../types';

import { REMUX_ERROR_EVENT } from './events';
import { DEFAULT_FEED, evictionRanges, nextFetch, toRanges, type FeedParams } from './bufferPlan';

const CHUNK_TIMEOUT_MS = 120000;

function waitEvent(target: EventTarget, type: string, errorType?: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const ok = () => {
            target.removeEventListener(type, ok);
            if (errorType) target.removeEventListener(errorType, bad);
            resolve();
        };
        const bad = () => {
            target.removeEventListener(type, ok);
            if (errorType) target.removeEventListener(errorType, bad);
            reject(new Error(`${errorType} event`));
        };
        target.addEventListener(type, ok);
        if (errorType) target.addEventListener(errorType, bad);
    });
}

interface Session {
    video: HTMLVideoElement;
    mediaSource: MediaSource;
    url: string;
    sourceBuffer: SourceBuffer | null;
    generation: number;
    endReachedAt: number | null;
    closed: boolean;
    wake: (() => void) | null;
    detach: () => void;
}

/**
 * Plays a local file through MediaSource: ffmpeg.wasm remuxes it chunk by chunk into fragmented MP4
 * (video always stream-copied; audio copied or transcoded to AAC/Opus). Chunks are produced around the
 * playhead, so seeking anywhere works (keyframe-accurate start, then the browser decodes to the exact time).
 */
export class MseRemuxer implements PreparedMedia {
    readonly mode: PreparedMode;
    durationMs: number | null;
    private readonly client: FfmpegClient;
    private mount: { path: string; release: () => void } | null = null;
    private fileStartS = 0;
    private probed = false;
    private session: Session | null = null;
    private disposed = false;
    private readonly feed: FeedParams;

    constructor(
        private readonly file: File,
        private readonly fileReport: LocalFileReport,
        options: { client?: FfmpegClient; feed?: FeedParams } = {}
    ) {
        this.mode = fileReport.playable === 'remux-audio' ? 'remux-audio' : 'remux';
        this.durationMs = fileReport.durationMs;
        this.client = options.client ?? FfmpegClient.shared();
        this.feed = options.feed ?? DEFAULT_FEED;
    }

    private get audioTarget(): AudioTarget {
        if (!this.fileReport.audioTrack) return 'none';
        if (this.mode === 'remux-audio') return this.fileReport.targetAudioCodec ?? 'aac';
        return 'copy';
    }

    private async ensureMounted(): Promise<string> {
        if (!this.mount) this.mount = await this.client.acquire(this.file);
        if (!this.probed) {
            this.probed = true;
            const res = await this.client.run('ffprobe', ffprobeJsonArgs(this.mount.path), [], 60000);
            const json = parseFfprobeOutput(res.stdout);
            if (json) {
                const p = tracksFromFfprobe(json);
                this.fileStartS = p.startS;
                if (this.durationMs === null && p.durationMs !== null) this.durationMs = Math.round(p.durationMs);
            }
        }
        return this.mount.path;
    }

    private async produce(startS: number, durationS: number): Promise<Uint8Array | null> {
        const input = await this.ensureMounted();
        const output = '/remux-chunk.mp4';
        const res = await this.client.run('ffmpeg', remuxChunkArgs({
            input, output, startS, durationS, fileStartS: this.fileStartS,
            audioOrdinal: this.fileReport.audioTrack?.ordinal ?? null, audio: this.audioTarget,
            audioCodec: this.fileReport.audioTrack?.codec ?? null
        }), [output], CHUNK_TIMEOUT_MS);
        const data = res.files[output];
        if (res.ret !== 0 && !data?.length) throw new FfmpegError(`ffmpeg remux failed (${res.ret})`, res.stderr);
        return data && data.length > 0 ? data : null;
    }

    async attach(video: HTMLVideoElement, startMs?: number): Promise<void> {
        if (this.disposed) throw new Error('PreparedMedia disposed');
        this.detachSession();
        const Ms = getMediaSourceClass();
        if (!Ms) throw new Error('MediaSource is not available');
        const mediaSource = new Ms();
        const managed = (window as unknown as { ManagedMediaSource?: unknown }).ManagedMediaSource === Ms;
        if (managed) (video as HTMLVideoElement & { disableRemotePlayback: boolean }).disableRemotePlayback = true;
        const url = URL.createObjectURL(mediaSource);
        const session: Session = {
            video, mediaSource, url, sourceBuffer: null, generation: 0, endReachedAt: null, closed: false, wake: null,
            detach: () => undefined
        };
        const onSeeking = () => {
            session.generation++;
            session.wake?.();
        };
        const onTick = () => session.wake?.();
        video.addEventListener('seeking', onSeeking);
        video.addEventListener('timeupdate', onTick);
        video.addEventListener('play', onTick);
        session.detach = () => {
            video.removeEventListener('seeking', onSeeking);
            video.removeEventListener('timeupdate', onTick);
            video.removeEventListener('play', onTick);
        };
        this.session = session;

        const opened = waitEvent(mediaSource, 'sourceopen');
        video.src = url;
        await opened;
        await this.ensureMounted();
        if (this.durationMs !== null) mediaSource.duration = this.durationMs / 1000;

        // First chunk: synchronously part of attach so the caller knows playback can start.
        const startS = Math.max(0, (startMs ?? 0) / 1000);
        const first = await this.produce(startS, this.feed.firstChunkS);
        if (session.closed) return;
        if (!first) throw new Error('ffmpeg produced no media for this file');
        const codecs = initSegmentCodecs(first);
        const mime = `video/mp4; codecs="${codecs.join(',')}"`;
        if (!Ms.isTypeSupported(mime)) throw new Error(`Browser rejected ${mime}`);
        const sb = mediaSource.addSourceBuffer(mime);
        sb.mode = 'segments';
        sb.timestampOffset = chunkTimestampOffset(this.fileStartS);
        session.sourceBuffer = sb;
        await this.append(session, first);
        if (startS > 0) video.currentTime = startS;
        void this.pump(session);
    }

    private async append(session: Session, data: Uint8Array): Promise<void> {
        const sb = session.sourceBuffer;
        if (!sb || session.closed) return;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const done = waitEvent(sb, 'updateend', 'error');
                sb.appendBuffer(data as Uint8Array<ArrayBuffer>);
                await done;
                return;
            } catch (e) {
                if (attempt === 0 && e instanceof DOMException && e.name === 'QuotaExceededError') {
                    await this.evict(session, 5, 30);
                    continue;
                }
                throw e;
            }
        }
    }

    private async evict(session: Session, behind?: number, ahead?: number): Promise<void> {
        const sb = session.sourceBuffer;
        if (!sb || session.closed) return;
        for (const r of evictionRanges(toRanges(sb.buffered), session.video.currentTime, behind, ahead)) {
            const done = waitEvent(sb, 'updateend');
            sb.remove(r.start, r.end);
            await done;
        }
    }

    private sleep(session: Session, ms: number): Promise<void> {
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                session.wake = null;
                resolve();
            }, ms);
            session.wake = () => {
                clearTimeout(timer);
                session.wake = null;
                resolve();
            };
        });
    }

    private endIfOpen(session: Session): void {
        const sb = session.sourceBuffer;
        if (session.mediaSource.readyState !== 'open' || !sb || sb.updating) return;
        try {
            session.mediaSource.endOfStream();
        } catch {
            // state changed under us
        }
    }

    /** Fetches and appends one chunk. */
    private async fetchChunk(session: Session, sb: SourceBuffer, startS: number, durationS: number): Promise<void> {
        const generation = session.generation;
        const before = JSON.stringify(toRanges(sb.buffered));
        const data = await this.produce(startS, durationS);
        if (session.closed || generation !== session.generation) return; // seek happened meanwhile: re-plan
        if (!data) {
            session.endReachedAt = startS;
            return;
        }
        await this.evict(session);
        await this.append(session, data);
        if (before === JSON.stringify(toRanges(sb.buffered))) session.endReachedAt = startS;
    }

    // eslint-disable-next-line sonarjs/cognitive-complexity -- feed loop with retry
    private async pump(session: Session): Promise<void> {
        let failures = 0;
        while (!session.closed && session.sourceBuffer) {
            const sb = session.sourceBuffer;
            const durationS = this.durationMs !== null ? this.durationMs / 1000 : NaN;
            const decision = nextFetch(toRanges(sb.buffered), session.video.currentTime, durationS, session.endReachedAt, this.feed);
            if (decision.action !== 'fetch') {
                if (decision.action === 'end') this.endIfOpen(session);
                await this.sleep(session, 1000);
                continue;
            }
            try {
                await this.fetchChunk(session, sb, decision.startS ?? 0, decision.durationS ?? this.feed.chunkS);
                failures = 0;
            } catch (e) {
                if (session.closed) return;
                failures++;
                console.error('[SyncPlay] remux chunk failed', e);
                if (failures >= 3) {
                    session.video.dispatchEvent(new CustomEvent(REMUX_ERROR_EVENT, { detail: e }));
                    return;
                }
                await this.sleep(session, 1000);
            }
        }
    }

    private detachSession(): void {
        const s = this.session;
        if (!s) return;
        s.closed = true;
        s.detach();
        s.wake?.();
        try {
            if (s.mediaSource.readyState === 'open') s.mediaSource.endOfStream();
        } catch {
            // ignore
        }
        if (s.video.src === s.url) {
            s.video.removeAttribute('src');
            s.video.load();
        }
        URL.revokeObjectURL(s.url);
        this.session = null;
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.detachSession();
        this.mount?.release();
        this.mount = null;
    }
}
