import { hex2, u8 } from './sniff/bytes';

/** `avc1.PPCCLL` from an AVCDecoderConfigurationRecord (MP4 `avcC` payload / MKV CodecPrivate). */
export function avcCodecString(avcC: Uint8Array | null | undefined, fourcc = 'avc1'): string {
    if (!avcC || avcC.length < 4 || avcC[0] !== 1) return `${fourcc}.640028`;
    return `${fourcc}.${hex2(avcC[1])}${hex2(avcC[2])}${hex2(avcC[3])}`;
}

function reverseBits32(v: number): number {
    let r = 0;
    for (let i = 0; i < 32; i++) {
        r = (r << 1) | ((v >>> i) & 1);
    }
    return r >>> 0;
}

/** `hvc1.P.C.TL.B…` (ISO/IEC 14496-15 Annex E) from an HEVCDecoderConfigurationRecord. */
export function hevcCodecString(hvcC: Uint8Array | null | undefined, fourcc = 'hvc1'): string {
    if (!hvcC || hvcC.length < 13) return `${fourcc}.1.6.L120.B0`;
    const b1 = u8(hvcC, 1);
    const space = ['', 'A', 'B', 'C'][b1 >> 6];
    const tier = (b1 >> 5) & 1 ? 'H' : 'L';
    const profile = b1 & 0x1f;
    const compat = ((hvcC[2] << 24) >>> 0) + ((hvcC[3] << 16) | (hvcC[4] << 8) | hvcC[5]);
    const level = hvcC[12];
    const constraints: string[] = [];
    for (let i = 6; i < 12; i++) constraints.push(hvcC[i].toString(16).toUpperCase());
    while (constraints.length > 1 && constraints[constraints.length - 1] === '0') constraints.pop();
    return `${fourcc}.${space}${profile}.${reverseBits32(compat).toString(16).toUpperCase()}.${tier}${level}.${constraints.join('.')}`;
}

/** `av01.P.LLT.DD` from an AV1CodecConfigurationRecord. */
export function av1CodecString(av1C: Uint8Array | null | undefined): string {
    if (!av1C || av1C.length < 3) return 'av01.0.08M.08';
    const profile = av1C[1] >> 5;
    const level = av1C[1] & 0x1f;
    const tier = av1C[2] >> 7 ? 'H' : 'M';
    const highBitDepth = (av1C[2] >> 6) & 1;
    const twelveBit = (av1C[2] >> 5) & 1;
    let depth = 8;
    if (highBitDepth) depth = twelveBit ? 12 : 10;
    return `av01.${profile}.${level < 10 ? '0' : ''}${level}${tier}.${depth < 10 ? '0' : ''}${depth}`;
}

/** `vp09.PP.LL.DD` from a VPCodecConfigurationRecord (MP4 `vpcC` payload after version/flags). */
export function vp9CodecString(vpcC: Uint8Array | null | undefined): string {
    if (!vpcC || vpcC.length < 3) return 'vp09.00.40.08';
    const pad = (n: number) => (n < 10 ? '0' : '') + n;
    return `vp09.${pad(vpcC[0])}.${pad(vpcC[1] || 40)}.${pad(vpcC[2] >> 4 || 8)}`;
}

/** Audio Object Type from an AudioSpecificConfig (MKV CodecPrivate / MP4 esds DecSpecificInfo). */
export function aacObjectType(asc: Uint8Array | null | undefined): number | null {
    if (!asc || asc.length < 1) return null;
    let aot = asc[0] >> 3;
    if (aot === 31 && asc.length >= 2) aot = 32 + (((asc[0] & 0x07) << 3) | (asc[1] >> 5));
    return aot || null;
}

/** Codec string a track would have inside fMP4 (used for MSE checks). */
export function mp4CodecString(codec: string, aacAot?: number | null): string | null {
    switch (codec) {
        case 'h264': return 'avc1.640028';
        case 'hevc': return 'hvc1.1.6.L120.B0';
        case 'av1': return 'av01.0.08M.08';
        case 'vp9': return 'vp09.00.40.08';
        case 'vp8': return 'vp8';
        case 'aac': return `mp4a.40.${aacAot || 2}`;
        case 'mp3': return 'mp4a.6B';
        case 'opus': return 'opus';
        case 'flac': return 'flac';
        case 'ac3': return 'ac-3';
        case 'eac3': return 'ec-3';
        default: return null;
    }
}

/** Codec string for `video/webm; codecs=…` checks. */
export function webmCodecString(codec: string, fallback: string | null): string | null {
    switch (codec) {
        case 'vp8': return 'vp8';
        case 'vp9': return fallback?.startsWith('vp09') ? fallback : 'vp9';
        case 'av1': return fallback ?? 'av01.0.08M.08';
        case 'opus': return 'opus';
        case 'vorbis': return 'vorbis';
        default: return fallback;
    }
}

const MKV_CODECS: Array<[string, string]> = [
    ['V_MPEG4/ISO/AVC', 'h264'],
    ['V_MPEGH/ISO/HEVC', 'hevc'],
    ['V_AV1', 'av1'],
    ['V_VP9', 'vp9'],
    ['V_VP8', 'vp8'],
    ['V_MPEG4/ISO', 'mpeg4'],
    ['V_MPEG2', 'mpeg2video'],
    ['V_MPEG1', 'mpeg1video'],
    ['V_MS/VFW/FOURCC', 'vfw'],
    ['V_THEORA', 'theora'],
    ['V_PRORES', 'prores'],
    ['A_AAC', 'aac'],
    ['A_AC3', 'ac3'],
    ['A_EAC3', 'eac3'],
    ['A_DTS', 'dts'],
    ['A_TRUEHD', 'truehd'],
    ['A_MLP', 'mlp'],
    ['A_OPUS', 'opus'],
    ['A_VORBIS', 'vorbis'],
    ['A_FLAC', 'flac'],
    ['A_MPEG/L3', 'mp3'],
    ['A_MPEG/L2', 'mp2'],
    ['A_MPEG/L1', 'mp1'],
    ['A_PCM', 'pcm'],
    ['A_ALAC', 'alac'],
    ['A_MS/ACM', 'acm']
];

/** Normalises a Matroska CodecID (prefix match). */
export function codecFromMatroska(codecId: string): string {
    for (const [prefix, name] of MKV_CODECS) {
        if (codecId === prefix || codecId.startsWith(prefix)) return name;
    }
    return codecId.toLowerCase();
}

const MP4_FOURCC: Record<string, string> = {
    avc1: 'h264', avc3: 'h264', hvc1: 'hevc', hev1: 'hevc', dvh1: 'hevc', dvhe: 'hevc', av01: 'av1',
    vp09: 'vp9', vp08: 'vp8', mp4v: 'mpeg4', 'mp2v': 'mpeg2video', jpeg: 'mjpeg', apch: 'prores',
    apcn: 'prores', apcs: 'prores', apco: 'prores', ap4h: 'prores',
    mp4a: 'aac', 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', fLaC: 'flac',
    dtsc: 'dts', dtsh: 'dts', dtsl: 'dts', dtse: 'dts', alac: 'alac', mlpa: 'truehd',
    lpcm: 'pcm', ipcm: 'pcm', sowt: 'pcm', twos: 'pcm', in24: 'pcm', in32: 'pcm', fl32: 'pcm', samr: 'amr_nb'
};

export function codecFromMp4Fourcc(fourcc: string): string {
    if (fourcc === '.mp3') return 'mp3';
    return MP4_FOURCC[fourcc] ?? fourcc.trim().toLowerCase();
}

/** MPEG-4 ObjectTypeIndication (esds) → codec. */
export function codecFromObjectType(oti: number): string | null {
    if (oti === 0x40 || oti === 0x66 || oti === 0x67 || oti === 0x68) return 'aac';
    if (oti === 0x69 || oti === 0x6b) return 'mp3';
    if (oti === 0xa5) return 'ac3';
    if (oti === 0xa6) return 'eac3';
    if (oti === 0xa9) return 'dts';
    if (oti === 0xad) return 'opus';
    if (oti === 0x20) return 'mpeg4';
    if (oti === 0x21) return 'h264';
    if (oti >= 0x60 && oti <= 0x65) return 'mpeg2video';
    if (oti === 0x6a) return 'mpeg1video';
    return null;
}

/** Audio codecs ffmpeg.wasm can decode and we are willing to transcode. */
export const TRANSCODABLE_AUDIO = new Set<string>([
    'ac3', 'eac3', 'dts', 'truehd', 'mlp', 'vorbis', 'flac', 'mp2', 'mp1', 'mp3', 'pcm', 'alac', 'opus', 'aac', 'amr_nb'
]);

/** Video codecs that can live in fMP4 for MSE (remux candidates). */
export const MSE_MP4_VIDEO = new Set<string>(['h264', 'hevc', 'av1', 'vp9']);
