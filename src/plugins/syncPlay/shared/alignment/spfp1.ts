/**
 * SPFP1 audio features (spec §5).
 *
 * DOM-free and dependency-free: bundled for the browser and for Node (syncplay-mpv).
 *
 * Input: mono PCM float32 at 8000 Hz. Frames of 200 samples, hop 200 (25 ms, 40 frames/s);
 * the incomplete tail frame is dropped.
 * e[i] = log10(1e-9 + mean(x²)) over frame i; d[0] = 0, d[i] = e[i] − e[i−1].
 */

export const SPFP1_SAMPLE_RATE = 8000;
export const SPFP1_FRAME_SIZE = 200;
export const SPFP1_FRAMES_PER_SECOND = SPFP1_SAMPLE_RATE / SPFP1_FRAME_SIZE;

/** Computes the SPFP1 feature vector (one value per 25 ms frame) from 8 kHz mono PCM. */
export function computeSpfp1(pcm8k: Float32Array): Float32Array {
    const frames = Math.floor(pcm8k.length / SPFP1_FRAME_SIZE);
    const out = new Float32Array(frames);
    let previous = 0;
    for (let i = 0; i < frames; i++) {
        const start = i * SPFP1_FRAME_SIZE;
        let sum = 0;
        for (let n = start; n < start + SPFP1_FRAME_SIZE; n++) {
            const x = pcm8k[n];
            sum += x * x;
        }
        const e = Math.log10(1e-9 + sum / SPFP1_FRAME_SIZE);
        out[i] = i === 0 ? 0 : e - previous;
        previous = e;
    }
    return out;
}

/**
 * Linear-interpolation resampler. Output length is floor(length · toRate / fromRate);
 * out[j] = x(j · fromRate / toRate) with linear interpolation, clamped at the last sample.
 * No anti-alias filter: callers downsampling by large factors should low-pass first
 * (see {@link boxLowPass}) when the input may contain energy above toRate / 2.
 */
export function resampleLinear(pcm: Float32Array, fromRate: number, toRate: number): Float32Array {
    if (Number.isNaN(fromRate) || Number.isNaN(toRate) || fromRate <= 0 || toRate <= 0) throw new RangeError('sample rates must be positive');
    if (fromRate === toRate) return pcm.slice();
    const outLength = Math.floor(pcm.length * toRate / fromRate);
    const out = new Float32Array(outLength);
    const step = fromRate / toRate;
    const last = pcm.length - 1;
    for (let j = 0; j < outLength; j++) {
        const pos = j * step;
        const i = Math.floor(pos);
        if (i >= last) {
            out[j] = pcm[last];
        } else {
            const frac = pos - i;
            out[j] = pcm[i] + (pcm[i + 1] - pcm[i]) * frac;
        }
    }
    return out;
}

/** Simple moving-average low-pass (window = round(fromRate / toRate)), used before decimation. */
export function boxLowPass(pcm: Float32Array, fromRate: number, toRate: number): Float32Array {
    const width = Math.max(1, Math.round(fromRate / toRate));
    if (width <= 1) return pcm.slice();
    const n = pcm.length;
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + pcm[i];
    const half = Math.floor(width / 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const lo = Math.max(0, i - half);
        const hi = Math.min(n, i - half + width);
        out[i] = (prefix[hi] - prefix[lo]) / (hi - lo);
    }
    return out;
}

/** Downsamples arbitrary-rate mono PCM to the SPFP1 rate (low-pass + linear interpolation). */
export function toSpfp1Rate(pcm: Float32Array, fromRate: number): Float32Array {
    if (fromRate === SPFP1_SAMPLE_RATE) return pcm;
    const filtered = fromRate > SPFP1_SAMPLE_RATE ? boxLowPass(pcm, fromRate, SPFP1_SAMPLE_RATE) : pcm;
    return resampleLinear(filtered, fromRate, SPFP1_SAMPLE_RATE);
}

/**
 * Reinterprets little-endian float32 bytes (ffmpeg `-f f32le`) as a Float32Array,
 * copying only when the input is not 4-byte aligned. Trailing partial samples are dropped.
 */
export function float32FromLeBytes(bytes: Uint8Array): Float32Array {
    const count = Math.floor(bytes.byteLength / 4);
    const littleEndianHost = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
    if (littleEndianHost && bytes.byteOffset % 4 === 0) {
        return new Float32Array(bytes.buffer, bytes.byteOffset, count);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
}

/** Plain-array form for the wire (`AlignmentSample.Features`), rounded to 6 decimals. */
export function featuresToArray(features: Float32Array): number[] {
    const out = new Array<number>(features.length);
    for (let i = 0; i < features.length; i++) out[i] = Math.round(features[i] * 1e6) / 1e6;
    return out;
}
