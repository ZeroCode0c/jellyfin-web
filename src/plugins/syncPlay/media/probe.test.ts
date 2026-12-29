import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hevcCodecString } from './codecs';
import { decidePlayability, probeLocalFile } from './probe';
import { bufferReader } from './sniff/bytes';
import { sniffMatroska } from './sniff/ebml';
import { sniffMagic } from './sniff/magic';
import { initSegmentCodecs, sniffMp4 } from './sniff/mp4';
import type { MediaCapabilities, TrackInfo } from './types';

function fixture(name: string): Uint8Array {
    return new Uint8Array(readFileSync(join(__dirname, '__tests__', 'fixtures', name)));
}

function fixtureFile(name: string): File {
    return new File([fixture(name) as Uint8Array<ArrayBuffer>], name);
}

/** Chrome-like capabilities: MP4/WebM natively, H.264/HEVC/VP9 + AAC/Opus/MP3/FLAC over MSE, no AC-3. */
const chrome: MediaCapabilities = {
    canPlayType: mime => {
        if (/x-matroska/.test(mime)) return '';
        if (/ac-3|ec-3|dts/.test(mime)) return '';
        if (/^video\/(mp4|webm)/.test(mime)) return 'probably';
        return '';
    },
    isTypeSupported: mime => mime.startsWith('video/mp4') && !/ac-3|ec-3/.test(mime)
};

const noHevc: MediaCapabilities = {
    canPlayType: mime => (/hvc1|hev1/.test(mime) ? '' : chrome.canPlayType(mime)),
    isTypeSupported: mime => !/hvc1|hev1/.test(mime) && chrome.isTypeSupported(mime)
};

describe('sniffMagic', () => {
    it.each([
        ['h264_aac.mp4', 'mp4'], ['h264_aac.mov', 'mp4'], ['h264_ac3.mkv', 'matroska'], ['vp9_opus.webm', 'matroska'],
        ['h264_mp2.mpegts', 'mpegts']
    ])('%s → %s', (name, kind) => {
        expect(sniffMagic(fixture(name).subarray(0, 1024))).toBe(kind);
    });
    it('detects other containers and unknown data', () => {
        const riff = new TextEncoder().encode('RIFF\0\0\0\0AVI LIST');
        expect(sniffMagic(riff)).toBe('avi');
        expect(sniffMagic(new TextEncoder().encode('OggS\0\x02'))).toBe('ogg');
        expect(sniffMagic(new TextEncoder().encode('FLV\x01'))).toBe('flv');
        expect(sniffMagic(new Uint8Array(1024))).toBe('unknown');
    });
});

describe('sniffMp4', () => {
    it('parses an MP4 with the moov after mdat', async () => {
        const r = await sniffMp4(bufferReader(fixture('h264_aac.mp4')));
        expect(r?.container).toBe('mp4');
        expect(r?.durationMs).toBeCloseTo(500, -1);
        const [v, a] = r?.tracks ?? [];
        expect(v).toMatchObject({ kind: 'video', codec: 'h264', codecString: 'avc1.42c00a', width: 64, height: 48, ordinal: 0 });
        expect(a).toMatchObject({ kind: 'audio', codec: 'aac', codecString: 'mp4a.40.2', channels: 1, sampleRate: 48000, ordinal: 0 });
    });

    it('recognises QuickTime', async () => {
        const r = await sniffMp4(bufferReader(fixture('h264_aac.mov')));
        expect(r?.container).toBe('mov');
        expect(r?.tracks.map(t => t.codec)).toEqual(['h264', 'aac']);
        expect(r?.tracks[1].codecString).toBe('mp4a.40.2');
    });

    it('parses fragmented MP4 with AC-3', async () => {
        const r = await sniffMp4(bufferReader(fixture('h264_ac3_frag.mp4')));
        expect(r?.fragmented).toBe(true);
        expect(r?.tracks.map(t => [t.codec, t.codecString])).toEqual([['h264', 'avc1.42c00a'], ['ac3', 'ac-3']]);
    });

    it('returns null for non-MP4 data and reads init segment codecs', async () => {
        expect(await sniffMp4(bufferReader(fixture('h264_ac3.mkv')))).toBeNull();
        expect(initSegmentCodecs(fixture('h264_ac3_frag.mp4'))).toEqual(['avc1.42c00a', 'ac-3']);
    });
});

describe('sniffMatroska', () => {
    it('parses H.264 + AC-3 Matroska', async () => {
        const r = await sniffMatroska(bufferReader(fixture('h264_ac3.mkv')));
        expect(r?.container).toBe('matroska');
        expect(r?.durationMs).toBeCloseTo(505, -1);
        expect(r?.hasCues).toBe(true);
        expect(r?.tracks[0]).toMatchObject({ kind: 'video', codec: 'h264', codecString: 'avc1.42c00a', sourceCodecId: 'V_MPEG4/ISO/AVC', width: 64 });
        expect(r?.tracks[1]).toMatchObject({ kind: 'audio', codec: 'ac3', codecString: 'ac-3', sourceCodecId: 'A_AC3', language: 'spa', channels: 1 });
    });

    it('parses HEVC + AAC and builds the hvc1 codec string', async () => {
        const r = await sniffMatroska(bufferReader(fixture('hevc_aac.mkv')));
        expect(r?.tracks[0].codec).toBe('hevc');
        expect(r?.tracks[0].codecString).toBe('hvc1.1.6.L30.90');
        expect(r?.tracks[1]).toMatchObject({ codec: 'aac', codecString: 'mp4a.40.2' });
    });

    it('parses WebM VP9 + Opus', async () => {
        const r = await sniffMatroska(bufferReader(fixture('vp9_opus.webm')));
        expect(r?.container).toBe('webm');
        expect(r?.tracks.map(t => t.codec)).toEqual(['vp9', 'opus']);
    });

    it('keeps default flags and ordinals for multiple audio tracks', async () => {
        const r = await sniffMatroska(bufferReader(fixture('h264_aac_dts.mkv')));
        const audio = r?.tracks.filter(t => t.kind === 'audio') ?? [];
        expect(audio.map(t => [t.codec, t.ordinal, t.isDefault])).toEqual([['aac', 0, false], ['dts', 1, true]]);
    });

    it('returns null for non-EBML data', async () => {
        expect(await sniffMatroska(bufferReader(fixture('h264_aac.mp4')))).toBeNull();
    });
});

describe('hevcCodecString', () => {
    it('follows ISO/IEC 14496-15 Annex E', () => {
        // Main profile, compat 0x60000000, level 93 (3.1), constraint 0x90
        const hvcC = new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0x90, 0, 0, 0, 0, 0, 93]);
        expect(hevcCodecString(hvcC)).toBe('hvc1.1.6.L93.90');
        const main10High = new Uint8Array([1, 0x22, 0x20, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 153]);
        expect(hevcCodecString(main10High, 'hev1')).toBe('hev1.2.4.H153.B0');
    });
});

describe('probeLocalFile', () => {
    it('plays MP4 H.264/AAC natively', async () => {
        const r = await probeLocalFile(fixtureFile('h264_aac.mp4'), { capabilities: chrome, deepProbe: false });
        expect(r).toMatchObject({ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', playable: 'native' });
        expect(r.mimeType).toBe('video/mp4; codecs="avc1.42c00a,mp4a.40.2"');
        expect(r.durationMs).toBe(500);
    });

    it('remuxes Matroska with AAC and transcodes AC-3 / picks the default DTS track', async () => {
        expect((await probeLocalFile(fixtureFile('hevc_aac.mkv'), { capabilities: chrome })).playable).toBe('remux');
        const ac3 = await probeLocalFile(fixtureFile('h264_ac3.mkv'), { capabilities: chrome });
        expect(ac3).toMatchObject({ playable: 'remux-audio', targetAudioCodec: 'aac', audioCodec: 'ac3' });
        const dts = await probeLocalFile(fixtureFile('h264_aac_dts.mkv'), { capabilities: chrome });
        expect(dts).toMatchObject({ playable: 'remux-audio', audioCodec: 'dts' });
        expect(dts.audioTrack?.ordinal).toBe(1);
    });

    it('transcodes AC-3 audio of an MP4 and plays WebM natively', async () => {
        expect((await probeLocalFile(fixtureFile('h264_ac3_frag.mp4'), { capabilities: chrome })).playable).toBe('remux-audio');
        expect((await probeLocalFile(fixtureFile('vp9_opus.webm'), { capabilities: chrome })).playable).toBe('native');
    });

    it('reports unsupported video with a reason', async () => {
        const r = await probeLocalFile(fixtureFile('hevc_aac.mkv'), { capabilities: noHevc });
        expect(r.playable).toBe('unsupported');
        expect(r.reason).toMatch(/hevc/);
    });

    it('without deep probe, other containers are unsupported', async () => {
        const r = await probeLocalFile(fixtureFile('h264_mp2.mpegts'), { capabilities: chrome, deepProbe: false });
        expect(r).toMatchObject({ container: 'mpegts', playable: 'unsupported' });
    });
});

describe('decidePlayability', () => {
    const v = (codec: string, codecString: string | null = null): TrackInfo => ({
        kind: 'video', ordinal: 0, codec, codecString, sourceCodecId: codec, isDefault: true
    });
    const a = (codec: string, codecString: string | null = null): TrackInfo => ({
        kind: 'audio', ordinal: 0, codec, codecString, sourceCodecId: codec, isDefault: true
    });

    it('falls back to Opus when AAC is not available over MSE', () => {
        const caps: MediaCapabilities = { canPlayType: () => '', isTypeSupported: m => !/mp4a|ac-3/.test(m) };
        expect(decidePlayability('matroska', v('h264', 'avc1.640028'), a('ac3', 'ac-3'), caps))
            .toMatchObject({ playable: 'remux-audio', targetAudioCodec: 'opus' });
    });

    it('asks about the profile the file actually has, not about the codec in general', () => {
        // 10-bit H.264 (avc1.6e…). Firefox decodes plenty of H.264 and none of this one, so
        // answering with a generic 8-bit string would wave the file through into a dead room.
        const noTenBit: MediaCapabilities = {
            canPlayType: () => '',
            isTypeSupported: m => m.startsWith('video/mp4') && !/avc1\.6e/.test(m)
        };
        const decision = decidePlayability('matroska', v('h264', 'avc1.6e000d'), a('flac', 'flac'), noTenBit);
        expect(decision.playable).toBe('unsupported');
        expect(decision.reason).toContain('avc1.6e000d');
        expect(decision.plans ?? []).toHaveLength(0);
    });

    it('rejects codecs browsers never decode, DRM and empty files', () => {
        expect(decidePlayability('matroska', v('mpeg2video'), a('aac'), chrome).playable).toBe('unsupported');
        expect(decidePlayability('mp4', v('encrypted'), null, chrome).reason).toMatch(/DRM/);
        expect(decidePlayability('mp4', null, null, chrome).playable).toBe('unsupported');
    });

    it('remuxes video-only Matroska and trusts only "probably" for x-matroska', () => {
        expect(decidePlayability('matroska', v('h264', 'avc1.640028'), null, chrome).playable).toBe('remux');
        const maybe: MediaCapabilities = { canPlayType: () => 'maybe', isTypeSupported: () => true };
        expect(decidePlayability('matroska', v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2'), maybe).playable).toBe('remux');
        const probably: MediaCapabilities = { canPlayType: () => 'probably', isTypeSupported: () => true };
        expect(decidePlayability('matroska', v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2'), probably).playable).toBe('native');
    });

    it('MSE-unavailable browsers can still play native files only', () => {
        const noMse: MediaCapabilities = { canPlayType: chrome.canPlayType, isTypeSupported: () => false };
        expect(decidePlayability('matroska', v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2'), noMse).playable).toBe('unsupported');
        expect(decidePlayability('mp4', v('h264', 'avc1.640028'), a('aac', 'mp4a.40.2'), noMse).playable).toBe('native');
    });
});
