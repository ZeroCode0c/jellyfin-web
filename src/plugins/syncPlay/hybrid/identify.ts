/** Turning a chosen local file into the group's queue (POST SyncPlay/Hybrid/Identify). */
import type { IdentifyCandidate } from '../shared/contracts';

/**
 * The candidate to queue without asking: a hash match (the library holds this very file), or the
 * only name match. With several name matches the user picks one.
 */
export function pickAutoCandidate(candidates: IdentifyCandidate[]): IdentifyCandidate | null {
    const byHash = candidates.filter(c => c.Match === 'Hash');
    if (byHash.length > 0) return byHash[0];
    return candidates.length === 1 ? candidates[0] : null;
}

/** "Show – S01E02 – Title", "Movie (2010)" or the bare name. */
export function candidateLabel(c: IdentifyCandidate): string {
    const pad = (n?: number | null) => {
        if (n === undefined || n === null) return '??';
        return n < 10 ? `0${n}` : String(n);
    };
    if (c.SeriesName) return `${c.SeriesName} – S${pad(c.ParentIndexNumber)}E${pad(c.IndexNumber)} – ${c.Name}`;
    return c.ProductionYear ? `${c.Name} (${c.ProductionYear})` : c.Name;
}
