import {
    aacObjectType, av1CodecString, avcCodecString, codecFromMatroska, hevcCodecString, mp4CodecString
} from '../codecs';
import type { TrackInfo } from '../types';

import { ascii, type ByteReader } from './bytes';

export interface MatroskaSniffResult {
    container: 'matroska' | 'webm';
    durationMs: number | null;
    tracks: TrackInfo[];
    /** Whether the Segment carries Cues (needed for fast seeking). */
    hasCues: boolean;
}

export const ID = {
    EBML: 0x1a45dfa3,
    DocType: 0x4282,
    Segment: 0x18538067,
    SeekHead: 0x114d9b74,
    Seek: 0x4dbb,
    SeekID: 0x53ab,
    SeekPosition: 0x53ac,
    Info: 0x1549a966,
    TimestampScale: 0x2ad7b1,
    Duration: 0x4489,
    Tracks: 0x1654ae6b,
    TrackEntry: 0xae,
    TrackType: 0x83,
    FlagDefault: 0x88,
    FlagEnabled: 0xb9,
    CodecID: 0x86,
    CodecPrivate: 0x63a2,
    Language: 0x22b59c,
    Video: 0xe0,
    PixelWidth: 0xb0,
    PixelHeight: 0xba,
    Audio: 0xe1,
    SamplingFrequency: 0xb5,
    Channels: 0x9f,
    Cluster: 0x1f43b675,
    Cues: 0x1c53bb6b,
    ContentEncodings: 0x6d80,
    ContentEncryption: 0x5035,
    Void: 0xec
} as const;

export interface Element {
    id: number;
    /** absolute offset of the data */
    dataStart: number;
    /** data size, or -1 for unknown size */
    size: number;
    headerSize: number;
}

/** Reads an element ID (marker bits kept). Returns [id, length] or null. */
export function readId(b: Uint8Array, o: number): [number, number] | null {
    const first = b[o];
    if (o >= b.length || first === 0) return null;
    let len = 1;
    while (len <= 4 && !(first & (0x80 >> (len - 1)))) len++;
    if (len > 4 || o + len > b.length) return null;
    let id = 0;
    for (let i = 0; i < len; i++) id = id * 256 + b[o + i];
    return [id, len];
}

/** Reads a data-size vint. Returns [size (-1 = unknown), length] or null. */
export function readSize(b: Uint8Array, o: number): [number, number] | null {
    const first = b[o];
    if (o >= b.length || first === 0) return null;
    let len = 1;
    while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
    if (len > 8 || o + len > b.length) return null;
    let value = first & (0xff >> len);
    let allOnes = value === (0xff >> len);
    for (let i = 1; i < len; i++) {
        value = value * 256 + b[o + i];
        if (b[o + i] !== 0xff) allOnes = false;
    }
    return [allOnes ? -1 : value, len];
}

/** Parses the element header at `b[o]` (offsets reported relative to `base`). */
export function readHeader(b: Uint8Array, o: number, base = 0): Element | null {
    const id = readId(b, o);
    if (!id) return null;
    const size = readSize(b, o + id[1]);
    if (!size) return null;
    return { id: id[0], size: size[0], headerSize: id[1] + size[1], dataStart: base + o + id[1] + size[1] };
}

/** Iterates elements inside `b[start, end)` (relative offsets). Stops at unknown-size children. */
export function* iterElements(b: Uint8Array, start: number, end: number): Generator<Element & { rel: number }> {
    let o = start;
    while (o < end) {
        const h = readHeader(b, o);
        if (!h) return;
        const rel = o + h.headerSize;
        if (h.size < 0) {
            yield { ...h, rel, size: end - rel };
            return;
        }
        if (rel + h.size > end) return;
        yield { ...h, rel };
        o = rel + h.size;
    }
}

export function readUint(b: Uint8Array, o: number, n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + b[o + i];
    return v;
}

export function readFloat(b: Uint8Array, o: number, n: number): number {
    const view = new DataView(b.buffer, b.byteOffset + o, n);
    if (n === 4) return view.getFloat32(0);
    if (n === 8) return view.getFloat64(0);
    return 0;
}

function trimNul(str: string): string {
    let n = str.length;
    while (n > 0 && str.charCodeAt(n - 1) === 0) n--;
    return str.slice(0, n);
}

interface RawTrack {
    type: number;
    codecId: string;
    codecPrivate: Uint8Array | null;
    isDefault: boolean;
    enabled: boolean;
    encrypted: boolean;
    language?: string;
    width?: number;
    height?: number;
    channels?: number;
    sampleRate?: number;
}

function readVideo(b: Uint8Array, start: number, end: number, t: RawTrack): void {
    for (const v of iterElements(b, start, end)) {
        if (v.id === ID.PixelWidth) t.width = readUint(b, v.rel, v.size);
        if (v.id === ID.PixelHeight) t.height = readUint(b, v.rel, v.size);
    }
}

function readAudio(b: Uint8Array, start: number, end: number, t: RawTrack): void {
    for (const a of iterElements(b, start, end)) {
        if (a.id === ID.Channels) t.channels = readUint(b, a.rel, a.size);
        if (a.id === ID.SamplingFrequency) t.sampleRate = readFloat(b, a.rel, a.size);
    }
}

function hasEncryption(b: Uint8Array, start: number, end: number): boolean {
    for (const ce of iterElements(b, start, end)) {
        for (const x of iterElements(b, ce.rel, ce.rel + ce.size)) {
            if (x.id === ID.ContentEncryption) return true;
        }
    }
    return false;
}

type FieldReader = (b: Uint8Array, e: Element & { rel: number }, t: RawTrack) => void;

const TRACK_FIELDS: Record<number, FieldReader> = {
    [ID.TrackType]: (b, e, t) => {
        t.type = readUint(b, e.rel, e.size);
    },
    [ID.CodecID]: (b, e, t) => {
        t.codecId = trimNul(ascii(b, e.rel, e.size));
    },
    [ID.CodecPrivate]: (b, e, t) => {
        t.codecPrivate = b.subarray(e.rel, e.rel + e.size);
    },
    [ID.FlagDefault]: (b, e, t) => {
        t.isDefault = readUint(b, e.rel, e.size) !== 0;
    },
    [ID.FlagEnabled]: (b, e, t) => {
        t.enabled = readUint(b, e.rel, e.size) !== 0;
    },
    [ID.Language]: (b, e, t) => {
        t.language = trimNul(ascii(b, e.rel, e.size));
    },
    [ID.Video]: (b, e, t) => readVideo(b, e.rel, e.rel + e.size, t),
    [ID.Audio]: (b, e, t) => readAudio(b, e.rel, e.rel + e.size, t),
    [ID.ContentEncodings]: (b, e, t) => {
        t.encrypted = hasEncryption(b, e.rel, e.rel + e.size);
    }
};

function matroskaCodecString(codec: string, codecId: string, priv: Uint8Array | null): string | null {
    if (codec === 'h264') return avcCodecString(priv);
    if (codec === 'hevc') return hevcCodecString(priv);
    if (codec === 'av1') return av1CodecString(priv && priv.length >= 4 ? priv : null);
    if (codec === 'aac') {
        let aot = aacObjectType(priv);
        if (!aot && codecId.includes('SBR')) aot = 5;
        return mp4CodecString('aac', aot);
    }
    return mp4CodecString(codec);
}

function parseTrackEntry(b: Uint8Array, start: number, end: number): Omit<TrackInfo, 'ordinal'> | null {
    const t: RawTrack = { type: 0, codecId: '', codecPrivate: null, isDefault: true, enabled: true, encrypted: false };
    for (const e of iterElements(b, start, end)) TRACK_FIELDS[e.id]?.(b, e, t);
    if (t.type !== 1 && t.type !== 2) return null;
    const codec = t.encrypted ? 'encrypted' : codecFromMatroska(t.codecId);
    return {
        kind: t.type === 1 ? 'video' : 'audio',
        codec,
        codecString: t.encrypted ? null : matroskaCodecString(codec, t.codecId, t.codecPrivate),
        sourceCodecId: t.codecId,
        isDefault: t.isDefault && t.enabled,
        language: t.language,
        width: t.width,
        height: t.height,
        channels: t.channels,
        sampleRate: t.sampleRate
    };
}

const HEAD_BYTES = 64 * 1024;
const MAX_LEVEL1_BYTES = 16 * 1024 * 1024;

function parseSeekHead(data: Uint8Array, segStart: number, into: Map<number, number>): void {
    for (const s of iterElements(data, 0, data.length)) {
        if (s.id !== ID.Seek) continue;
        let sid = 0;
        let pos = -1;
        for (const f of iterElements(data, s.rel, s.rel + s.size)) {
            if (f.id === ID.SeekID) sid = readUint(data, f.rel, f.size);
            if (f.id === ID.SeekPosition) pos = readUint(data, f.rel, f.size);
        }
        if (sid && pos >= 0) into.set(sid, segStart + pos);
    }
}

function parseInfo(data: Uint8Array): number | null {
    let scale = 1000000;
    let duration: number | null = null;
    for (const e of iterElements(data, 0, data.length)) {
        if (e.id === ID.TimestampScale) scale = readUint(data, e.rel, e.size);
        if (e.id === ID.Duration) duration = readFloat(data, e.rel, e.size);
    }
    return duration !== null && duration > 0 ? duration * scale / 1e6 : null;
}

function parseTracks(data: Uint8Array): TrackInfo[] {
    const out: TrackInfo[] = [];
    const counters = { video: 0, audio: 0 };
    for (const e of iterElements(data, 0, data.length)) {
        if (e.id !== ID.TrackEntry) continue;
        const t = parseTrackEntry(data, e.rel, e.rel + e.size);
        if (t) out.push({ ...t, ordinal: counters[t.kind]++ });
    }
    return out;
}

interface Level1State {
    info: Uint8Array | null;
    tracks: Uint8Array | null;
    hasCues: boolean;
    seekTargets: Map<number, number>;
}

function has(state: Level1State, id: number): boolean {
    if (id === ID.Info) return !!state.info;
    if (id === ID.Tracks) return !!state.tracks;
    return state.hasCues;
}

async function readLevel1(reader: ByteReader, offset: number): Promise<{ el: Element; data: Uint8Array | null } | null> {
    const h = await reader.read(offset, 16);
    const el = readHeader(h, 0, offset);
    if (!el) return null;
    const want = el.id === ID.Info || el.id === ID.Tracks || el.id === ID.SeekHead;
    if (!want || el.size < 0 || el.size > MAX_LEVEL1_BYTES) return { el, data: null };
    return { el, data: await reader.read(el.dataStart, el.size) };
}

function absorb(state: Level1State, segStart: number, el: Element, data: Uint8Array | null): void {
    if (el.id === ID.Cues) state.hasCues = true;
    if (!data) return;
    if (el.id === ID.Info) state.info = data;
    else if (el.id === ID.Tracks) state.tracks = data;
    else if (el.id === ID.SeekHead) parseSeekHead(data, segStart, state.seekTargets);
}

/** Sniffs Matroska / WebM. Returns null when the file is not EBML. */
// eslint-disable-next-line sonarjs/cognitive-complexity -- linear header walk, kept in one place for readability
export async function sniffMatroska(reader: ByteReader): Promise<MatroskaSniffResult | null> {
    const head = await reader.read(0, HEAD_BYTES);
    const ebml = readHeader(head, 0);
    if (!ebml || ebml.id !== ID.EBML || ebml.size < 0) return null;
    let docType = 'matroska';
    for (const e of iterElements(head, ebml.headerSize, ebml.headerSize + ebml.size)) {
        if (e.id === ID.DocType) docType = trimNul(ascii(head, e.rel, e.size));
    }
    const container = docType === 'webm' ? 'webm' : 'matroska';
    const segOffset = ebml.headerSize + ebml.size;
    const seg = readHeader(await reader.read(segOffset, 16), 0, segOffset);
    if (!seg || seg.id !== ID.Segment) return { container, durationMs: null, tracks: [], hasCues: false };
    const segStart = seg.dataStart;
    const segEnd = seg.size < 0 ? reader.size : Math.min(reader.size, segStart + seg.size);
    const state: Level1State = { info: null, tracks: null, hasCues: false, seekTargets: new Map() };

    // Linear scan of level-1 elements until the first Cluster.
    let offset = segStart;
    for (let guard = 0; offset < segEnd && guard < 256; guard++) {
        const r = await readLevel1(reader, offset);
        if (!r) break;
        absorb(state, segStart, r.el, r.data);
        if (r.el.id === ID.Cluster || r.el.size < 0) break;
        offset = r.el.dataStart + r.el.size;
    }
    // Follow the SeekHead for anything placed after the clusters.
    for (const id of [ID.Info, ID.Tracks, ID.Cues]) {
        const target = state.seekTargets.get(id);
        if (has(state, id) || target === undefined || target >= reader.size) continue;
        const r = await readLevel1(reader, target);
        if (r && r.el.id === id) absorb(state, segStart, r.el, r.data);
    }
    return {
        container,
        durationMs: state.info ? parseInfo(state.info) : null,
        tracks: state.tracks ? parseTracks(state.tracks) : [],
        hasCues: state.hasCues
    };
}
