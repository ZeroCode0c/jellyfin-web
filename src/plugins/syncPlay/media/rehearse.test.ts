/**
 * The ladder: what the room does when an engine refuses a route.
 *
 * The dry run itself needs ffmpeg.wasm and a real SourceBuffer, so here it is injected: these tests
 * are about the decision made from its answers, which is where the old table used to be wrong.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { probeLocalFile } from './probe';
import type { LocalFileReport, MediaCapabilities, MsePlan, RehearsalFailure } from './types';

function fixture(name: string): File {
    const bytes = new Uint8Array(readFileSync(join(__dirname, '__tests__', 'fixtures', name)));
    return new File([ bytes as Uint8Array<ArrayBuffer> ], name);
}

/** Plays H.264 with AAC, Opus or FLAC over MSE; no Matroska natively. Like Firefox. */
const browser: MediaCapabilities = {
    canPlayType: () => '',
    isTypeSupported: mime => mime.startsWith('video/mp4') && !/ac-3|ec-3|dts/.test(mime)
};

/** A dry run that refuses the plans named, with ffmpeg's own kind of complaint. */
function refusing(...refused: Array<'remux' | 'aac' | 'opus'>) {
    const tried: MsePlan[] = [];
    const run = (_f: File, _r: LocalFileReport, plan: MsePlan): Promise<RehearsalFailure | null> => {
        tried.push(plan);
        const name = plan.playable === 'remux' ? 'remux' : plan.targetAudioCodec ?? 'aac';
        return Promise.resolve(refused.includes(name as 'remux' | 'aac' | 'opus') ?
            { plan, stage: 'ffmpeg' as const, reason: `${name} refused` } :
            null);
    };
    return { run, tried };
}

describe('the fallback ladder', () => {
    it('keeps copying the audio when the conversion works', async () => {
        const { run, tried } = refusing();
        const report = await probeLocalFile(fixture('h264_aac.mp4'), { capabilities: browser, rehearseWith: run });
        expect(report.playable).toBe('remux');
        expect(tried).toHaveLength(1);
    });

    it('steps down to converting the audio when the muxer refuses to copy it', async () => {
        const { run, tried } = refusing('remux');
        const report = await probeLocalFile(fixture('h264_aac.mp4'), { capabilities: browser, rehearseWith: run });
        // This is the FLAC case: the browser can decode it, ffmpeg will not write it.
        expect(report.playable).toBe('remux-audio');
        expect(report.targetAudioCodec).toBe('aac');
        expect(tried.map(p => p.playable)).toEqual([ 'remux', 'remux-audio' ]);
        expect(report.rehearsals).toHaveLength(1);
        expect(report.rehearsals?.[0].stage).toBe('ffmpeg');
    });

    it('goes on to Opus when AAC is refused too', async () => {
        const { run, tried } = refusing('remux', 'aac');
        const report = await probeLocalFile(fixture('h264_aac.mp4'), { capabilities: browser, rehearseWith: run });
        expect(report.playable).toBe('remux-audio');
        expect(report.targetAudioCodec).toBe('opus');
        expect(tried).toHaveLength(3);
    });

    it('calls the file unplayable only once every route has really been tried', async () => {
        const { run, tried } = refusing('remux', 'aac', 'opus');
        const report = await probeLocalFile(fixture('h264_aac.mp4'), { capabilities: browser, rehearseWith: run });
        expect(report.playable).toBe('unsupported');
        expect(tried).toHaveLength(3);
        expect(report.rehearsals).toHaveLength(3);
        // The reason names the engine that refused, not a guess about codecs.
        expect(report.reason).toContain('the converter refused it');
    });

    it('does not rehearse what the browser already plays by itself', async () => {
        const { run, tried } = refusing('remux', 'aac', 'opus');
        const native: MediaCapabilities = { canPlayType: () => 'probably', isTypeSupported: () => true };
        const report = await probeLocalFile(fixture('h264_aac.mp4'), { capabilities: native, rehearseWith: run });
        expect(report.playable).toBe('native');
        expect(tried).toHaveLength(0);
    });
});
