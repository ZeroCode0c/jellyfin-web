// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { spqh1, spqh1FromRegions } from './spqh1';

function patternFile(size: number): Uint8Array {
    const data = new Uint8Array(size);
    for (let i = 0; i < size; i++) data[i] = i % 251;
    return data;
}

function reader(data: Uint8Array) {
    const reads: Array<[number, number]> = [];
    const read = (offset: number, length: number) => {
        reads.push([offset, length]);
        return Promise.resolve(data.subarray(offset, offset + length));
    };
    return { read, reads };
}

describe('spqh1', () => {
    it.each([
        [200000, 'e19d5212c9812cd6'],
        [100000, 'e59c5111c783a536'],
        [1000, '080f0a0f16111b82']
    ])('matches the spec vector for size %i', async (size, expected) => {
        const data = patternFile(size);
        const { read, reads } = reader(data);
        await expect(spqh1(read, size)).resolves.toBe(expected);
        const n = Math.min(65536, size);
        expect(reads).toEqual([[0, n], [size - n, n]]);
    });

    it('zero-pads a final partial word and hashes the empty file as its size', () => {
        expect(spqh1FromRegions(0, new Uint8Array(0), new Uint8Array(0))).toBe('0000000000000000');
        // size 3, bytes 01 02 03 twice → 3 + 2 * 0x030201
        const bytes = new Uint8Array([1, 2, 3]);
        expect(spqh1FromRegions(3, bytes, bytes)).toBe('0000000000060405');
    });

    it('wraps modulo 2^64', () => {
        const ff = new Uint8Array(8).fill(0xff);
        // 1 + (2^64 - 1) + (2^64 - 1) = 2^65 - 1 ≡ 2^64 - 1 (mod 2^64)
        expect(spqh1FromRegions(1, ff, ff)).toBe('ffffffffffffffff');
    });

    it('rejects short reads', async () => {
        await expect(spqh1(() => Promise.resolve(new Uint8Array(10)), 1000)).rejects.toThrow(/Short read/);
    });
});
