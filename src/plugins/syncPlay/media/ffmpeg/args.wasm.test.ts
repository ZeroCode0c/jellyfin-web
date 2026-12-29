// @vitest-environment node
/**
 * Runs the argument builders against the real single-thread ffmpeg.wasm core (the same binary the
 * browser loads) under Node, to pin down the timestamp behaviour the MSE remuxer relies on.
 */
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { computeSpfp1, float32FromLeBytes } from '../../shared/alignment/spfp1';
import { u32, u64 } from '../sniff/bytes';
import { initSegmentCodecs, iterBoxes } from '../sniff/mp4';

import { alignmentDecodeArgs, chunkTimestampOffset, ffprobeJsonArgs, remuxChunkArgs } from './args';
import { parseFfprobeOutput, tracksFromFfprobe } from '../ffprobeTracks';

interface Core {
    FS: { writeFile(p: string, d: Uint8Array): void; readFile(p: string): Uint8Array; unlink(p: string): void };
    ret: number;
    exec(...a: string[]): void;
    ffprobe(...a: string[]): void;
    reset(): void;
    setLogger(fn: (l: { type: string; message: string }) => void): void;
}

const coreDir = join(process.cwd(), 'node_modules/@ffmpeg/core/dist/umd');
const haveCore = existsSync(join(coreDir, 'ffmpeg-core.wasm'));

let core: Core;
let stdout: string[] = [];

function run(tool: 'exec' | 'ffprobe', args: string[]): number {
    stdout = [];
    core[tool](...args);
    const ret = core.ret;
    core.reset();
    return ret;
}

/** MSE view of the first sample of each track: (tfdt + first composition offset) / timescale. */

function firstPresentation(buf: Uint8Array): Record<number, number> {
    const timescales: Record<number, number> = {};
    const out: Record<number, number> = {};
    // eslint-disable-next-line sonarjs/cognitive-complexity -- test-only box walker
    const walk = (start: number, end: number, ctx: { track?: number; tfdt?: number }) => {
        for (const b of iterBoxes(buf, start, end)) {
            if (b.type === 'tkhd') ctx.track = u32(buf, b.start + (buf[b.start] ? 20 : 12));
            if (b.type === 'mdhd' && ctx.track !== undefined) timescales[ctx.track] = u32(buf, b.start + (buf[b.start] ? 20 : 12));
            if (b.type === 'tfhd') ctx.track = u32(buf, b.start + 4);
            if (b.type === 'tfdt') ctx.tfdt = buf[b.start] ? u64(buf, b.start + 4) : u32(buf, b.start + 4);
            if (b.type === 'trun' && ctx.track !== undefined && !(ctx.track in out)) {
                const flags = u32(buf, b.start) & 0xffffff;
                let q = b.start + 8;
                if (flags & 1) q += 4;
                if (flags & 4) q += 4;
                for (const bit of [0x100, 0x200, 0x400]) if (flags & bit) q += 4;
                let cto = 0;
                if (flags & 0x800) cto = buf[b.start] ? (u32(buf, q) | 0) : u32(buf, q);
                out[ctx.track] = ((ctx.tfdt ?? 0) + cto) / timescales[ctx.track];
            }
            if (['moov', 'trak', 'mdia', 'moof', 'traf'].includes(b.type)) walk(b.start, b.end, ctx);
        }
    };
    walk(0, buf.length, {});
    return out;
}

describe.skipIf(!haveCore)('ffmpeg.wasm argument builders', () => {
    beforeAll(async () => {
        const g = globalThis as unknown as { self?: unknown; location?: unknown };
        g.self = globalThis;
        if (!g.location) g.location = { href: `file://${coreDir}/ffmpeg-core.js` };
        const require = createRequire(join(coreDir, 'x.js'));
        const create = require('./ffmpeg-core.js') as (o: object) => Promise<Core>;
        core = await create({ wasmBinary: readFileSync(join(coreDir, 'ffmpeg-core.wasm')) });
        core.setLogger(l => {
            if (l.type === 'stdout') stdout.push(l.message);
        });
        // 6 s H.264 (keyframe every 1 s, B-frames) + AC-3 source, generated inside the wasm core
        const ret = run('exec', ['-f', 'lavfi', '-i', 'testsrc=d=6:s=64x48:r=24', '-f', 'lavfi', '-i', 'sine=f=440:d=6:sample_rate=48000',
            '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '24', '-bf', '2', '-c:a', 'ac3', '-f', 'matroska', '/src.mkv']);
        expect(ret).toBe(0);
    }, 60000);

    it('ffprobe JSON is parsed into tracks', () => {
        // ffprobe's ret is not meaningful in ffmpeg.wasm; the JSON on stdout is
        run('ffprobe', ffprobeJsonArgs('/src.mkv'));
        const parsed = tracksFromFfprobe(parseFfprobeOutput(stdout) ?? {});
        expect(parsed.tracks.map(t => t.codec)).toEqual(['h264', 'ac3']);
        expect(parsed.durationMs).toBeGreaterThan(5900);
        expect(parsed.startS).toBe(0);
    });

    it.each([
        [0, 2, 0],
        [2.5, 2, 2],
        [3, 2, 2]
    ])('a chunk from %ss (%ss long) keeps absolute timestamps (keyframe %ss)', (startS, durationS, keyframe) => {
        const args = remuxChunkArgs({ input: '/src.mkv', output: '/chunk.mp4', startS, durationS, fileStartS: 0, audioOrdinal: 0, audio: 'aac' });
        expect(run('exec', args)).toBe(0);
        const out = core.FS.readFile('/chunk.mp4');
        core.FS.unlink('/chunk.mp4');
        expect(initSegmentCodecs(out)).toEqual(['avc1.4d400a', 'mp4a.40.2']);
        const first = firstPresentation(out);
        const offset = chunkTimestampOffset(0);
        // Matroska's 1 ms timestamps leave a few ms of rounding
        expect(Math.abs(first[1] + offset - keyframe)).toBeLessThan(0.01);
        // audio starts with the demuxed cluster, minus AAC priming (1024 samples)
        expect(Math.abs(first[2] + offset - keyframe)).toBeLessThan(0.1);
        expect(first[1] + offset).toBeLessThanOrEqual(startS + 0.01);
    });

    it('stream-copies AAC audio', () => {
        expect(run('exec', ['-nocopyts', '-i', '/src.mkv', '-c:v', 'copy', '-c:a', 'aac', '-f', 'matroska', '/aac.mkv'])).toBe(0);
        const args = remuxChunkArgs({ input: '/aac.mkv', output: '/c.mp4', startS: 1.5, durationS: 2, fileStartS: 0, audioOrdinal: 0, audio: 'copy' });
        expect(run('exec', args)).toBe(0);
        const out = core.FS.readFile('/c.mp4');
        core.FS.unlink('/c.mp4');
        expect(initSegmentCodecs(out)).toEqual(['avc1.4d400a', 'mp4a.40.2']);
        expect(Math.abs(firstPresentation(out)[1] - 10 - 1)).toBeLessThan(0.05);
    });

    it('stream-copies the ADTS AAC of an MPEG-TS, which the MP4 muxer refuses raw', () => {
        // MPEG-TS carries AAC as ADTS. Copied into MP4 without `aac_adtstoasc` the muxer rejects
        // every audio packet ("Malformed AAC bitstream detected"), and the chunk that reaches MSE
        // has no audio at all.
        expect(run('exec', ['-nocopyts', '-i', '/src.mkv', '-c:v', 'copy', '-c:a', 'aac', '-f', 'mpegts', '/src.ts'])).toBe(0);
        const args = remuxChunkArgs({
            input: '/src.ts', output: '/ts.mp4', startS: 1.5, durationS: 2,
            fileStartS: 1.4, audioOrdinal: 0, audio: 'copy', audioCodec: 'aac'
        });
        expect(args).toContain('aac_adtstoasc');
        expect(run('exec', args)).toBe(0);
        const out = core.FS.readFile('/ts.mp4');
        core.FS.unlink('/ts.mp4');
        // The audio track must be there *with samples*: that is what the muxer was dropping.
        expect(initSegmentCodecs(out)).toEqual(['avc1.4d400a', 'mp4a.40.2']);
        expect(firstPresentation(out)[2]).toBeGreaterThan(0);
    });

    it('leaves the AAC of a Matroska alone: it is already in ASC form', () => {
        const args = remuxChunkArgs({
            input: '/aac.mkv', output: '/x.mp4', startS: 1.5, durationS: 2,
            fileStartS: 0, audioOrdinal: 0, audio: 'copy', audioCodec: 'aac'
        });
        expect(run('exec', args)).toBe(0);
        core.FS.unlink('/x.mp4');
    });

    it.each([
        [ 'flac', 'flac', 'flac in MP4 is experimental' ],
        [ 'ac3', 'ac3', 'the AC3 header needs a packet in hand' ]
    ])('stream-copies %s into MP4, which the muxer refuses by default (%s)', (codec, encoder) => {
        const src = `/src_${codec}.mkv`;
        expect(run('exec', [ '-nocopyts', '-i', '/src.mkv', '-c:v', 'copy', '-c:a', encoder, '-f', 'matroska', src ])).toBe(0);
        const args = remuxChunkArgs({
            input: src, output: '/c.mp4', startS: 1.5, durationS: 2,
            fileStartS: 0, audioOrdinal: 0, audio: 'copy', audioCodec: codec
        });
        expect(run('exec', args)).toBe(0);
        const out = core.FS.readFile('/c.mp4');
        core.FS.unlink('/c.mp4');
        expect(initSegmentCodecs(out).length).toBe(2);
        expect(out.length).toBeGreaterThan(1000);
    });

    it('alignment decode is not affected by -copyts of a previous remux', () => {
        run('exec', remuxChunkArgs({ input: '/src.mkv', output: '/c.mp4', startS: 1, durationS: 1, fileStartS: 0, audioOrdinal: 0, audio: 'aac' }));
        core.FS.unlink('/c.mp4');
        expect(run('exec', alignmentDecodeArgs('/src.mkv', '/a.raw', 1, 2))).toBe(0);
        const pcm = float32FromLeBytes(core.FS.readFile('/a.raw'));
        core.FS.unlink('/a.raw');
        expect(pcm.length).toBe(2.5 * 8000);
    });

    it('decodes an alignment window with ≥ seconds·40 SPFP1 frames', () => {
        expect(run('exec', alignmentDecodeArgs('/src.mkv', '/a.raw', 1, 3))).toBe(0);
        const pcm = float32FromLeBytes(core.FS.readFile('/a.raw'));
        core.FS.unlink('/a.raw');
        expect(pcm.length).toBeGreaterThanOrEqual(3 * 8000);
        const features = computeSpfp1(pcm);
        expect(features.length).toBeGreaterThanOrEqual(120);
        // constant sine: energy differences ≈ 0 inside the window
        expect(Math.abs(features[60])).toBeLessThan(0.01);
    });
});
