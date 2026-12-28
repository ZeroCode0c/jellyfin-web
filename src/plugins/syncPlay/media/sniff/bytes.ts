/** Random-access reader over a file; never loads more than requested. */
export interface ByteReader {
    readonly size: number;
    /** Reads up to `length` bytes at `offset` (shorter at EOF). */
    read(offset: number, length: number): Promise<Uint8Array>;
}

function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
    if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
        reader.readAsArrayBuffer(blob);
    });
}

export function blobReader(blob: Blob): ByteReader {
    return {
        size: blob.size,
        async read(offset, length) {
            const start = Math.max(0, Math.min(offset, blob.size));
            const end = Math.max(start, Math.min(offset + length, blob.size));
            return new Uint8Array(await blobToArrayBuffer(blob.slice(start, end)));
        }
    };
}

export function bufferReader(bytes: Uint8Array): ByteReader {
    return {
        size: bytes.length,
        read(offset, length) {
            const start = Math.max(0, Math.min(offset, bytes.length));
            return Promise.resolve(bytes.subarray(start, Math.min(bytes.length, start + length)));
        }
    };
}

/** Big-endian helpers (DataView-free so they work on subarrays). */
export function u8(b: Uint8Array, o: number): number {
    return b[o];
}
export function u16(b: Uint8Array, o: number): number {
    return (b[o] << 8) | b[o + 1];
}
export function u24(b: Uint8Array, o: number): number {
    return (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
}
export function u32(b: Uint8Array, o: number): number {
    return ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
}
/** 64-bit unsigned as a double (exact below 2^53). */
export function u64(b: Uint8Array, o: number): number {
    return u32(b, o) * 0x100000000 + u32(b, o + 4);
}
export function ascii(b: Uint8Array, o: number, n: number): string {
    let s = '';
    for (let i = o; i < o + n && i < b.length; i++) s += String.fromCharCode(b[i]);
    return s;
}
export function hex2(n: number): string {
    return (n < 16 ? '0' : '') + n.toString(16);
}
