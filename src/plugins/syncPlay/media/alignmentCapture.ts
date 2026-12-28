import { SPFP1_FRAMES_PER_SECOND, computeSpfp1, featuresToArray, float32FromLeBytes } from '../shared/alignment/spfp1';

import { captureFromElement } from './webAudioCapture';

export type AlignmentCaptureFn = (localStartMs: number, seconds: number) => Promise<number[] | null>;

export interface AlignmentCaptureOptions {
    /** Audio track ordinal (`0:a:N`); default: ffmpeg's default stream selection (same as the server). */
    audioOrdinal?: number | null;
    /** Skip ffmpeg.wasm and capture the element audio directly. */
    webAudioOnly?: boolean;
}

/**
 * Returns the `captureAlignment` hook for the core: SPFP1 features of `[localStartMs, +seconds)` of the
 * local file, exactly `seconds·40` values (frame 0 = `localStartMs`), or null on failure.
 * Prefers decoding the window straight from the File with ffmpeg.wasm (WORKERFS mount, no full copy;
 * independent of playback); falls back to recording the `<video>` element through Web Audio.
 */
export function createAlignmentCapture(file: File, video: HTMLVideoElement, options: AlignmentCaptureOptions = {}): AlignmentCaptureFn {
    let ffmpegBroken = !!options.webAudioOnly;

    const viaFfmpeg = async (localStartMs: number, seconds: number): Promise<number[] | null> => {
        const [{ FfmpegClient }, { alignmentDecodeArgs }] = await Promise.all([
            import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/FfmpegClient'),
            import(/* webpackChunkName: "syncplay-ffmpeg" */ './ffmpeg/args')
        ]);
        const client = FfmpegClient.shared();
        const mount = await client.acquire(file);
        try {
            const out = '/alignment.f32';
            const res = await client.run('ffmpeg', alignmentDecodeArgs(mount.path, out, localStartMs / 1000, seconds, options.audioOrdinal), [out], 120000);
            const bytes = res.files[out];
            if (!bytes?.length) return null;
            const features = computeSpfp1(float32FromLeBytes(bytes));
            const exact = Math.floor(seconds * SPFP1_FRAMES_PER_SECOND);
            // a window cut short by EOF is still usable if most of it is there
            if (features.length < exact * 0.9) return null;
            return featuresToArray(features.subarray(0, Math.min(exact, features.length)));
        } finally {
            mount.release();
        }
    };

    return async (localStartMs, seconds) => {
        if (!ffmpegBroken) {
            try {
                const r = await viaFfmpeg(localStartMs, seconds);
                if (r) return r;
            } catch (e) {
                console.warn('[SyncPlay] ffmpeg alignment capture failed, falling back to Web Audio', e);
                ffmpegBroken = true;
            }
        }
        return captureFromElement(video, localStartMs, seconds);
    };
}
