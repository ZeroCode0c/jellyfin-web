import {
    aacObjectType, av1CodecString, avcCodecString, codecFromMp4Fourcc, codecFromObjectType, hevcCodecString,
    mp4CodecString, vp9CodecString
} from '../codecs';
import type { TrackInfo } from '../types';

import { ascii, type ByteReader, u16, u32, u64 } from './bytes';

export interface Mp4SniffResult {
    container: 'mp4' | 'mov';
    durationMs: number | null;
    tracks: TrackInfo[];
    /** True when the file is fragmented (moov contains mvex). */
    fragmented: boolean;
    majorBrand: string;
}

interface Box {
    type: string;
    /** offset of the payload, relative to the buffer */
    start: number;
    /** end of the box, relative to the buffer */
    end: number;
}

const MAX_MOOV_BYTES = 128 * 1024 * 1024;

/** Iterates child boxes in `buf[start, end)`. */
export function* iterBoxes(buf: Uint8Array, start: number, end: number): Generator<Box> {
    let o = start;
    while (o + 8 <= end) {
        let size = u32(buf, o);
        const type = ascii(buf, o + 4, 4);
        let header = 8;
        if (size === 1) {
            if (o + 16 > end) return;
            size = u64(buf, o + 8);
            header = 16;
        } else if (size === 0) {
            size = end - o;
        }
        if (size < header || o + size > end) return;
        yield { type, start: o + header, end: o + size };
        o += size;
    }
}

function child(buf: Uint8Array, box: Box, type: string): Box | null {
    for (const b of iterBoxes(buf, box.start, box.end)) {
        if (b.type === type) return b;
    }
    return null;
}

function children(buf: Uint8Array, box: Box, type: string): Box[] {
    const out: Box[] = [];
    for (const b of iterBoxes(buf, box.start, box.end)) {
        if (b.type === type) out.push(b);
    }
    return out;
}

function path(buf: Uint8Array, box: Box | null, ...types: string[]): Box | null {
    let cur = box;
    for (const t of types) {
        if (!cur) return null;
        cur = child(buf, cur, t);
    }
    return cur;
}

/** Reads an MPEG-4 descriptor length (1–4 bytes, 7 bits each). */
function descriptorLength(buf: Uint8Array, o: number): [number, number] {
    let len = 0;
    let i = 0;
    for (; i < 4; i++) {
        const b = buf[o + i];
        len = (len << 7) | (b & 0x7f);
        if (!(b & 0x80)) break;
    }
    return [len, o + i + 1];
}

/** Parses esds → { objectType, audioObjectType }. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- MPEG-4 descriptor walk
export function parseEsds(buf: Uint8Array, box: Box): { oti: number | null; aot: number | null } {
    let o = box.start + 4; // version/flags
    const end = box.end;
    let oti: number | null = null;
    let aot: number | null = null;
    while (o + 2 <= end) {
        const tag = buf[o];
        const [len, payload] = descriptorLength(buf, o + 1);
        if (tag === 0x03) {
            // ES_Descriptor: ES_ID(2) flags(1) [dependsOn(2)] [url] [OCR(2)]
            const flags = buf[payload + 2];
            let p = payload + 3;
            if (flags & 0x80) p += 2;
            if (flags & 0x40) p += 1 + buf[p];
            if (flags & 0x20) p += 2;
            o = p;
            continue;
        }
        if (tag === 0x04) {
            oti = buf[payload];
            o = payload + 13;
            continue;
        }
        if (tag === 0x05) {
            aot = aacObjectType(buf.subarray(payload, Math.min(end, payload + len)));
            break;
        }
        o = payload + len;
    }
    return { oti, aot };
}

function videoCodecString(buf: Uint8Array, inner: Box, codec: string, fourcc: string): string | null {
    const find = (t: string) => {
        const b = child(buf, inner, t);
        return b ? buf.subarray(b.start, b.end) : null;
    };
    switch (codec) {
        case 'h264':
            return avcCodecString(find('avcC'), fourcc === 'avc3' ? 'avc3' : 'avc1');
        case 'hevc':
            return hevcCodecString(find('hvcC'), fourcc === 'hev1' ? 'hev1' : 'hvc1');
        case 'av1':
            return av1CodecString(find('av1C'));
        case 'vp9': {
            const vpcC = find('vpcC');
            return vp9CodecString(vpcC ? vpcC.subarray(4) : null);
        }
        default:
            return mp4CodecString(codec);
    }
}

function parseVideoEntry(buf: Uint8Array, entry: Box, fourcc: string): Partial<TrackInfo> {
    const codec = codecFromMp4Fourcc(fourcc);
    const inner: Box = { type: fourcc, start: entry.start + 78, end: entry.end };
    return {
        sourceCodecId: fourcc,
        codec,
        width: u16(buf, entry.start + 24),
        height: u16(buf, entry.start + 26),
        codecString: videoCodecString(buf, inner, codec, fourcc)
    };
}

function mp4aCodec(buf: Uint8Array, esds: Box): { codec: string; codecString: string | null } {
    const { oti, aot } = parseEsds(buf, esds);
    const codec = oti === null ? 'aac' : codecFromObjectType(oti) ?? 'aac';
    if (codec !== 'aac') return { codec, codecString: mp4CodecString(codec) };
    const codecString = oti === 0x40 || oti === null ? `mp4a.40.${aot || 2}` : `mp4a.${oti.toString(16)}`;
    return { codec, codecString };
}

function parseAudioEntry(buf: Uint8Array, entry: Box, fourcc: string, isQuickTime: boolean): Partial<TrackInfo> {
    const version = u16(buf, entry.start + 8);
    let extra = 0;
    if (isQuickTime && version === 1) extra = 16;
    else if (isQuickTime && version === 2) extra = 36;
    let inner: Box = { type: fourcc, start: entry.start + 28 + extra, end: entry.end };
    // QuickTime may wrap esds in a 'wave' box
    inner = child(buf, inner, 'wave') ?? inner;
    const esds = child(buf, inner, 'esds');
    const base = { sourceCodecId: fourcc, channels: u16(buf, entry.start + 16), sampleRate: u32(buf, entry.start + 24) / 65536 };
    if (fourcc === 'mp4a' && esds) return { ...base, ...mp4aCodec(buf, esds) };
    const codec = codecFromMp4Fourcc(fourcc);
    return { ...base, codec, codecString: mp4CodecString(codec) };
}

function parseMovieDuration(buf: Uint8Array, moov: Box): number | null {
    const mvhd = child(buf, moov, 'mvhd');
    if (!mvhd) return null;
    const v1 = buf[mvhd.start] === 1;
    const timescale = v1 ? u32(buf, mvhd.start + 20) : u32(buf, mvhd.start + 12);
    if (!timescale) return null;
    const duration = v1 ? u64(buf, mvhd.start + 24) : u32(buf, mvhd.start + 16);
    if (duration && duration !== 0xffffffff) return duration * 1000 / timescale;
    const mehd = path(buf, moov, 'mvex', 'mehd');
    if (!mehd) return null;
    const d = buf[mehd.start] ? u64(buf, mehd.start + 4) : u32(buf, mehd.start + 4);
    return d ? d * 1000 / timescale : null;
}

function mdhdLanguage(buf: Uint8Array, mdhd: Box | null): string | undefined {
    if (!mdhd) return undefined;
    const code = u16(buf, mdhd.start + (buf[mdhd.start] ? 32 : 20));
    if (!code || code === 0x7fff || code === 0x55c4) return undefined;
    return String.fromCharCode(((code >> 10) & 31) + 0x60, ((code >> 5) & 31) + 0x60, (code & 31) + 0x60);
}

function parseTrak(buf: Uint8Array, trak: Box, isQuickTime: boolean): Omit<TrackInfo, 'ordinal'> | null {
    const mdia = child(buf, trak, 'mdia');
    const hdlr = path(buf, mdia, 'hdlr');
    const stsd = path(buf, mdia, 'minf', 'stbl', 'stsd');
    if (!mdia || !hdlr || !stsd) return null;
    const handler = ascii(buf, hdlr.start + 8, 4);
    if (handler !== 'vide' && handler !== 'soun') return null;
    const first = iterBoxes(buf, stsd.start + 8, stsd.end).next();
    if (first.done) return null;
    const entry = first.value;
    const tkhd = child(buf, trak, 'tkhd');
    const kind = handler === 'vide' ? 'video' : 'audio';
    let parsed: Partial<TrackInfo>;
    if (entry.type === 'encv' || entry.type === 'enca') {
        const frma = path(buf, { type: entry.type, start: entry.start + (kind === 'video' ? 78 : 28), end: entry.end }, 'sinf', 'frma');
        parsed = { sourceCodecId: frma ? `encrypted:${ascii(buf, frma.start, 4)}` : 'encrypted', codec: 'encrypted', codecString: null };
    } else {
        parsed = kind === 'video' ? parseVideoEntry(buf, entry, entry.type) : parseAudioEntry(buf, entry, entry.type, isQuickTime);
    }
    return {
        kind,
        codec: parsed.codec ?? 'unknown',
        codecString: parsed.codecString ?? null,
        sourceCodecId: parsed.sourceCodecId ?? entry.type,
        isDefault: tkhd ? (buf[tkhd.start + 3] & 1) === 1 : true,
        language: mdhdLanguage(buf, child(buf, mdia, 'mdhd')),
        width: parsed.width,
        height: parsed.height,
        channels: parsed.channels,
        sampleRate: parsed.sampleRate
    };
}

/** Parses a complete `moov` payload. */
export function parseMoov(buf: Uint8Array, moov: Box, isQuickTime: boolean): Omit<Mp4SniffResult, 'container' | 'majorBrand'> {
    const tracks: TrackInfo[] = [];
    const counters = { video: 0, audio: 0 };
    for (const trak of children(buf, moov, 'trak')) {
        const t = parseTrak(buf, trak, isQuickTime);
        if (t) tracks.push({ ...t, ordinal: counters[t.kind]++ });
    }
    return { durationMs: parseMovieDuration(buf, moov), tracks, fragmented: !!child(buf, moov, 'mvex') };
}

/** Sniffs an ISO-BMFF / QuickTime file. Returns null when the file is not MP4-like. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- top-level box walk
export async function sniffMp4(reader: ByteReader): Promise<Mp4SniffResult | null> {
    let offset = 0;
    let majorBrand = '';
    let sawFtyp = false;
    let guard = 0;
    while (offset + 8 <= reader.size && guard++ < 10000) {
        const head = await reader.read(offset, 16);
        if (head.length < 8) break;
        let size = u32(head, 0);
        const type = ascii(head, 4, 4);
        let header = 8;
        if (size === 1) {
            size = u64(head, 8);
            header = 16;
        } else if (size === 0) {
            size = reader.size - offset;
        }
        if (!/^[\x20-\x7e]{4}$/.test(type) || size < header) return null;
        if (type === 'ftyp') {
            sawFtyp = true;
            const ftyp = await reader.read(offset + header, Math.min(size - header, 64));
            majorBrand = ascii(ftyp, 0, 4);
        } else if (type === 'moov') {
            if (size > MAX_MOOV_BYTES) return null;
            const buf = await reader.read(offset, size);
            const isQuickTime = majorBrand === 'qt  ';
            const parsed = parseMoov(buf, { type, start: header, end: buf.length }, isQuickTime);
            return { container: isQuickTime ? 'mov' : 'mp4', majorBrand, ...parsed };
        } else if (offset === 0 && !['free', 'skip', 'wide', 'mdat', 'pnot', 'uuid'].includes(type)) {
            return null;
        }
        offset += size;
    }
    if (!sawFtyp) return null;
    return { container: majorBrand === 'qt  ' ? 'mov' : 'mp4', majorBrand, durationMs: null, tracks: [], fragmented: false };
}

/** Parses the moov of an in-memory init segment (e.g. ffmpeg output) and returns `[videoCodec, audioCodec]` strings. */
export function initSegmentCodecs(buf: Uint8Array): string[] {
    for (const box of iterBoxes(buf, 0, buf.length)) {
        if (box.type === 'moov') {
            const { tracks } = parseMoov(buf, box, false);
            return tracks.map(t => t.codecString).filter((s): s is string => !!s);
        }
    }
    return [];
}
