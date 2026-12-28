import { describe, expect, it } from 'vitest';

import { boxLowPass, computeSpfp1, featuresToArray, float32FromLeBytes, resampleLinear, toSpfp1Rate } from './spfp1';

function testVector(): Float32Array {
    const x = new Float32Array(16000);
    for (let n = 0; n < x.length; n++) {
        x[n] = Math.sin(2 * Math.PI * 440 * n / 8000) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * n / 8000));
    }
    return x;
}

describe('computeSpfp1', () => {
    it('matches the spec test vector', () => {
        const d = computeSpfp1(testVector());
        expect(d.length).toBe(80);
        const first = [0, 0.063031, 0.058239, 0.053757, 0.049544, 0.045565];
        for (let i = 0; i < first.length; i++) expect(d[i]).toBeCloseTo(first[i], 4);
        expect(d[40]).toBeCloseTo(-0.068184, 4);
        let sum = 0;
        for (const v of d) sum += Math.abs(v);
        expect(Math.abs(sum - 12.574281)).toBeLessThan(1e-4);
    });

    it('drops the incomplete tail frame and handles silence/empty input', () => {
        expect(computeSpfp1(new Float32Array(399)).length).toBe(1);
        expect(computeSpfp1(new Float32Array(0)).length).toBe(0);
        const silent = computeSpfp1(new Float32Array(1000));
        expect(Array.from(silent)).toEqual([0, 0, 0, 0, 0]);
    });

    it('is invariant to gain (log-energy differences)', () => {
        // envelope bounded away from zero so the 1e-9 floor is irrelevant
        const x = Float32Array.from({ length: 8000 }, (_, n) => Math.sin(n * 0.3) * (0.6 + 0.4 * Math.sin(n / 500)));
        const y = x.map(v => v * 0.25);
        const a = computeSpfp1(x);
        const b = computeSpfp1(y);
        for (let i = 0; i < a.length; i++) expect(b[i]).toBeCloseTo(a[i], 4);
    });
});

describe('resampleLinear', () => {
    it('has floor(n·to/from) samples and interpolates linearly', () => {
        const ramp = Float32Array.from({ length: 48 }, (_, i) => i);
        const out = resampleLinear(ramp, 48000, 8000);
        expect(out.length).toBe(8);
        expect(Array.from(out)).toEqual([0, 6, 12, 18, 24, 30, 36, 42]);
        const up = resampleLinear(Float32Array.from([0, 1, 2]), 1, 2);
        expect(Array.from(up)).toEqual([0, 0.5, 1, 1.5, 2, 2]);
    });

    it('returns a copy for equal rates and rejects bad rates', () => {
        const x = Float32Array.from([1, 2, 3]);
        const y = resampleLinear(x, 8000, 8000);
        expect(y).not.toBe(x);
        expect(Array.from(y)).toEqual([1, 2, 3]);
        expect(() => resampleLinear(x, 0, 8000)).toThrow(RangeError);
    });

    it('preserves the features of a signal through 48k → 8k', () => {
        const x8 = testVector();
        // build the same envelope at 48 kHz
        const x48 = new Float32Array(96000);
        for (let n = 0; n < x48.length; n++) {
            x48[n] = Math.sin(2 * Math.PI * 440 * n / 48000) * (0.5 + 0.5 * Math.sin(2 * Math.PI * 0.5 * n / 48000));
        }
        const a = computeSpfp1(x8);
        const b = computeSpfp1(toSpfp1Rate(x48, 48000));
        expect(b.length).toBe(a.length);
        let err = 0;
        for (let i = 1; i < a.length; i++) err = Math.max(err, Math.abs(a[i] - b[i]));
        expect(err).toBeLessThan(0.01);
    });
});

describe('helpers', () => {
    it('boxLowPass averages a constant to itself and smooths alternation', () => {
        expect(Array.from(boxLowPass(new Float32Array([2, 2, 2, 2]), 4, 1))).toEqual([2, 2, 2, 2]);
        const alt = Float32Array.from({ length: 12 }, (_, i) => (i % 2 ? 1 : -1));
        const f = boxLowPass(alt, 2, 1);
        for (let i = 1; i < f.length - 1; i++) expect(f[i]).toBe(0);
    });

    it('float32FromLeBytes decodes aligned and unaligned buffers', () => {
        const src = Float32Array.from([1.5, -2.25, 3]);
        const bytes = new Uint8Array(src.buffer);
        expect(Array.from(float32FromLeBytes(bytes))).toEqual([1.5, -2.25, 3]);
        const shifted = new Uint8Array(bytes.length + 1);
        shifted.set(bytes, 1);
        expect(Array.from(float32FromLeBytes(shifted.subarray(1)))).toEqual([1.5, -2.25, 3]);
        expect(float32FromLeBytes(new Uint8Array(7)).length).toBe(1);
    });

    it('featuresToArray rounds to 6 decimals', () => {
        expect(featuresToArray(Float32Array.from([0.1234567, -1]))).toEqual([0.123457, -1]);
    });
});
