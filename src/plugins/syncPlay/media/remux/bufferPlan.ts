/** Pure helpers for the MSE feed loop (unit-tested). */

export interface Range {
    start: number;
    end: number;
}

export function toRanges(tr: TimeRanges): Range[] {
    const out: Range[] = [];
    for (let i = 0; i < tr.length; i++) out.push({ start: tr.start(i), end: tr.end(i) });
    return out;
}

/** The buffered range that contains `t` (with a small tolerance before its start). */
export function rangeAt(ranges: Range[], t: number, tolerance = 0.3): Range | null {
    for (const r of ranges) {
        if (t >= r.start - tolerance && t < r.end) return r;
    }
    return null;
}

export interface FeedDecision {
    action: 'wait' | 'fetch' | 'end';
    startS?: number;
    durationS?: number;
}

export interface FeedParams {
    aheadS: number;
    chunkS: number;
    firstChunkS: number;
}

export const DEFAULT_FEED: FeedParams = { aheadS: 40, chunkS: 20, firstChunkS: 6 };

/** Decides what to fetch next for playhead `t`. `durationS` may be NaN/Infinity when unknown. */
export function nextFetch(ranges: Range[], t: number, durationS: number, endReachedAt: number | null, p: FeedParams = DEFAULT_FEED): FeedDecision {
    const r = rangeAt(ranges, t);
    const known = Number.isFinite(durationS) && durationS > 0;
    const from = r ? r.end : t;
    if ((known && from >= durationS - 0.25) || (endReachedAt !== null && from >= endReachedAt - 0.25)) return { action: 'end' };
    if (r && r.end - t >= p.aheadS) return { action: 'wait' };
    const durationS2 = r && r.end - t > 2 ? p.chunkS : p.firstChunkS;
    return { action: 'fetch', startS: Math.max(0, from), durationS: durationS2 };
}

/** Ranges to remove to keep memory bounded: everything older than `t - keepBehindS` and far-ahead islands. */
export function evictionRanges(ranges: Range[], t: number, keepBehindS = 30, keepAheadS = 120): Range[] {
    const out: Range[] = [];
    const lo = t - keepBehindS;
    const hi = t + keepAheadS;
    for (const r of ranges) {
        if (r.start < lo) out.push({ start: r.start, end: Math.min(r.end, lo) });
        if (r.end > hi) out.push({ start: Math.max(r.start, hi), end: r.end });
    }
    return out.filter(x => x.end - x.start > 0.5);
}
