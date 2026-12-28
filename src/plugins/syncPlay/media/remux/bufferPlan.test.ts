import { describe, expect, it } from 'vitest';

import { evictionRanges, nextFetch, rangeAt } from './bufferPlan';

describe('bufferPlan', () => {
    it('finds the range around the playhead', () => {
        const ranges = [{ start: 0, end: 10 }, { start: 30, end: 50 }];
        expect(rangeAt(ranges, 5)).toEqual(ranges[0]);
        expect(rangeAt(ranges, 29.8)).toEqual(ranges[1]);
        expect(rangeAt(ranges, 20)).toBeNull();
        expect(rangeAt(ranges, 10)).toBeNull();
    });

    it('fetches a short chunk at the playhead when nothing is buffered there (start / seek)', () => {
        expect(nextFetch([], 0, 100, null)).toEqual({ action: 'fetch', startS: 0, durationS: 6 });
        expect(nextFetch([{ start: 0, end: 10 }], 70, 100, null)).toEqual({ action: 'fetch', startS: 70, durationS: 6 });
    });

    it('continues from the end of the current range, waits when far enough ahead', () => {
        expect(nextFetch([{ start: 0, end: 10 }], 2, 100, null)).toEqual({ action: 'fetch', startS: 10, durationS: 20 });
        expect(nextFetch([{ start: 0, end: 50 }], 5, 100, null)).toEqual({ action: 'wait' });
    });

    it('ends at the known duration or when ffmpeg produced nothing more', () => {
        expect(nextFetch([{ start: 80, end: 99.9 }], 90, 100, null)).toEqual({ action: 'end' });
        expect(nextFetch([{ start: 0, end: 12 }], 5, NaN, 12)).toEqual({ action: 'end' });
        expect(nextFetch([{ start: 0, end: 12 }], 5, NaN, null).action).toBe('fetch');
    });

    it('evicts far behind and far ahead', () => {
        expect(evictionRanges([{ start: 0, end: 200 }], 100)).toEqual([{ start: 0, end: 70 }, { start: 220, end: 200 }].filter(r => r.end > r.start));
        expect(evictionRanges([{ start: 60, end: 80 }], 100)).toEqual([{ start: 60, end: 70 }]);
        expect(evictionRanges([{ start: 75, end: 120 }], 100)).toEqual([]);
    });
});
