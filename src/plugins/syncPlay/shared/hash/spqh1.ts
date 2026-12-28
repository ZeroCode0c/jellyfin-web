/**
 * SPQH1 quick hash (spec §4):
 *   h = fileSize (uint64); add every little-endian uint64 word of the first min(65536, size) bytes and of
 *   the last min(65536, size) bytes (regions may overlap; a final partial word is zero-padded), mod 2^64.
 *   Output: 16 lowercase hex chars.
 *
 * Implemented with two uint32 halves (no BigInt: the web build targets ES5/ES2015 libs).
 */

export const SPQH1_CHUNK = 65536;

export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

const TWO_32 = 4294967296;

class U64 {
    hi = 0;
    lo = 0;

    constructor(value: number) {
        this.lo = value % TWO_32;
        this.hi = Math.floor(value / TWO_32) % TWO_32;
    }

    addWords(lo: number, hi: number): void {
        const sumLo = this.lo + lo;
        const carry = sumLo >= TWO_32 ? 1 : 0;
        this.lo = sumLo - carry * TWO_32;
        this.hi = (this.hi + hi + carry) % TWO_32;
    }

    toHex(): string {
        return hex8(this.hi) + hex8(this.lo);
    }
}

function hex8(n: number): string {
    const s = n.toString(16);
    return '00000000'.slice(s.length) + s;
}

function addRegion(h: U64, bytes: Uint8Array): void {
    const len = bytes.length;
    for (let i = 0; i < len; i += 8) {
        let lo = 0;
        let hi = 0;
        for (let b = 0; b < 4; b++) {
            const idx = i + b;
            if (idx < len) lo += bytes[idx] * Math.pow(2, 8 * b);
        }
        for (let b = 0; b < 4; b++) {
            const idx = i + 4 + b;
            if (idx < len) hi += bytes[idx] * Math.pow(2, 8 * b);
        }
        h.addWords(lo, hi);
    }
}

/** Synchronous variant over in-memory head/tail regions. */
export function spqh1FromRegions(size: number, head: Uint8Array, tail: Uint8Array): string {
    const h = new U64(size);
    addRegion(h, head);
    addRegion(h, tail);
    return h.toHex();
}

/** Computes SPQH1 using a random-access reader (File.slice in browsers, fs.read in Node). */
export async function spqh1(read: ReadRange, size: number): Promise<string> {
    if (size < 0 || !isFinite(size)) throw new Error(`Invalid size: ${size}`);
    const n = Math.min(SPQH1_CHUNK, size);
    const head = n > 0 ? await read(0, n) : new Uint8Array(0);
    const tail = n > 0 ? await read(size - n, n) : new Uint8Array(0);
    if (head.length !== n || tail.length !== n) {
        throw new Error(`Short read: expected ${n} bytes, got ${head.length}/${tail.length}`);
    }
    return spqh1FromRegions(size, head, tail);
}
