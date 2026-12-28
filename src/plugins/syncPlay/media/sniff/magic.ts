import type { ContainerKind } from '../types';

import { ascii } from './bytes';

/** Guesses the container from the first bytes (≥ 1 KB recommended). */
export function sniffMagic(head: Uint8Array): ContainerKind {
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
        return 'matroska';
    }
    if (head.length >= 8 && ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(ascii(head, 4, 4))) return 'mp4';
    if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'AVI ') return 'avi';
    if (ascii(head, 0, 4) === 'OggS') return 'ogg';
    if (ascii(head, 0, 3) === 'FLV') return 'flv';
    if (isTransportStream(head, 188, 0) || isTransportStream(head, 192, 4)) return 'mpegts';
    return 'unknown';
}

/** MPEG-TS: sync byte 0x47 every 188 bytes (192 with a 4-byte prefix for M2TS). */
function isTransportStream(head: Uint8Array, packet: number, lead: number): boolean {
    for (let i = 0; i < 4; i++) {
        if (head[lead + i * packet] !== 0x47) return false;
    }
    return true;
}
