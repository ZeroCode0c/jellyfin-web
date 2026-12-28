/** Formatting helpers of the hybrid SyncPlay UI. */

const pad2 = (n: number) => (n < 10 ? '0' : '') + n;

/** `h:mm:ss` or `m:ss`. */
export function formatTime(ms: number | null | undefined): string {
    if (ms === null || ms === undefined || !isFinite(ms) || ms < 0) return '--:--';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/** Signed integer milliseconds, e.g. `+120` / `-35` / `0`. */
export function formatSignedMs(ms: number): string {
    const r = Math.round(ms);
    return r > 0 ? `+${r}` : String(r);
}
