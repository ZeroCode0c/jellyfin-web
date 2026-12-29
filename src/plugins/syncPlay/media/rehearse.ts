/**
 * The dry run.
 *
 * Whether a file can be played is a question about two engines that know nothing of each other:
 * ffmpeg's MP4 muxer, which has to write the fragment, and the browser's own buffer, which has to
 * accept it. Predicting their answers from tables of codec names is how this code used to decide,
 * and every wrong row showed up as a dead room: FLAC refused as "experimental", AAC from MPEG-TS
 * dropped for being ADTS, AC3 unable to write its header.
 *
 * So instead of predicting, measure: convert one second of the file for real and push it into a
 * throwaway SourceBuffer. Whatever survives that is known to work, and whatever does not is known
 * before the user is told anything.
 */
import { getMediaSourceClass } from './probe';
import { initSegmentCodecs } from './sniff/mp4';
import type { LocalFileReport, MsePlan, RehearsalFailure } from './types';

/** Enough of the file to hold a keyframe and a few audio frames. */
const REHEARSAL_S = 1;
const FFMPEG_TIMEOUT_MS = 60000;
/** A SourceBuffer that neither accepts nor refuses is itself a refusal. */
const APPEND_TIMEOUT_MS = 15000;

function settle<T>(promise: Promise<T>, ms: number, whenLate: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(whenLate)), ms);
        const stop = () => clearTimeout(timer);
        promise.then(
            value => {
                stop();
                resolve(value);
            },
            (error: unknown) => {
                stop();
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        );
    });
}

function waitEvent(target: EventTarget, type: string, errorType?: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const done = (fn: () => void) => {
            target.removeEventListener(type, ok);
            if (errorType) target.removeEventListener(errorType, bad);
            fn();
        };
        const ok = () => done(resolve);
        const bad = () => done(() => reject(new Error(`${errorType} event`)));
        target.addEventListener(type, ok);
        if (errorType) target.addEventListener(errorType, bad);
    });
}

function message(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** Converts one second of `file` under `plan`. Throws with ffmpeg's own words when it refuses. */
async function convertSample(file: File, report: LocalFileReport, plan: MsePlan): Promise<Uint8Array> {
    const [ { FfmpegClient }, { remuxChunkArgs } ] = await Promise.all([
        import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/FfmpegClient'),
        import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/args')
    ]);
    const client = FfmpegClient.shared();
    const mount = await client.acquire(file);
    const output = '/rehearsal.mp4';
    try {
        const res = await client.run('ffmpeg', remuxChunkArgs({
            input: mount.path,
            output,
            startS: 0,
            durationS: REHEARSAL_S,
            fileStartS: report.startS ?? 0,
            audioOrdinal: report.audioTrack?.ordinal ?? null,
            audio: plan.playable === 'remux-audio' ? (plan.targetAudioCodec ?? 'aac') : 'copy',
            audioCodec: report.audioTrack?.codec ?? null
        }), [ output ], FFMPEG_TIMEOUT_MS);
        const data = res.files[output];
        if (!data?.length) throw new Error(res.stderr.slice(-2).join(' | ') || `ffmpeg produced nothing (${res.ret})`);
        return data;
    } finally {
        mount.release();
    }
}

/** Pushes `bytes` into a throwaway SourceBuffer. Throws when the browser will not have them. */
async function appendOnce(bytes: Uint8Array): Promise<void> {
    const Ms = getMediaSourceClass();
    // No MediaSource to ask (tests, or a browser without it): ffmpeg's word is all there is.
    if (!Ms || typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') return;

    const codecs = initSegmentCodecs(bytes);
    if (!codecs.length) throw new Error('the converted fragment declares no track');
    const mime = `video/mp4; codecs="${codecs.join(',')}"`;
    if (!Ms.isTypeSupported(mime)) throw new Error(`this browser does not accept ${mime}`);

    const mediaSource = new Ms();
    const url = URL.createObjectURL(mediaSource);
    const video = document.createElement('video');
    video.src = url;
    try {
        await settle(waitEvent(mediaSource, 'sourceopen'), APPEND_TIMEOUT_MS, 'the browser never opened the buffer');
        const sourceBuffer = mediaSource.addSourceBuffer(mime);
        const appended = waitEvent(sourceBuffer, 'updateend', 'error');
        sourceBuffer.appendBuffer(bytes as BufferSource);
        await settle(appended, APPEND_TIMEOUT_MS, 'the browser never finished reading the fragment');
        if (sourceBuffer.buffered.length === 0) throw new Error('the browser buffered nothing of the fragment');
    } finally {
        video.removeAttribute('src');
        try {
            if (mediaSource.readyState === 'open') mediaSource.endOfStream();
        } catch { /* already torn down */ }
        URL.revokeObjectURL(url);
    }
}

/**
 * Tries `plan` on `file` for real. Returns null when it works, or what went wrong and which of the
 * two engines said so.
 */
export async function rehearse(file: File, report: LocalFileReport, plan: MsePlan): Promise<RehearsalFailure | null> {
    let sample: Uint8Array;
    try {
        sample = await convertSample(file, report, plan);
    } catch (e) {
        return { plan, stage: 'ffmpeg', reason: message(e) };
    }
    try {
        await appendOnce(sample);
        return null;
    } catch (e) {
        return { plan, stage: 'mediasource', reason: message(e) };
    }
}
