/**
 * Automatic audio alignment.
 *
 * - Own status `NeedsAlignment` (for the current item) and a capture function available: after 10 s of
 *   playback capture `alignmentSampleSeconds` from the current local position and POST
 *   `SyncPlay/Hybrid/Alignment`. At most ALIGNMENT_MAX_ATTEMPTS attempts, 60 s apart, while still
 *   `NeedsAlignment`. The mapping is always the one the server sends (a failed alignment keeps the
 *   manual offset server-side; the client never changes the offset on its own).
 * - Own status `Aligned`: a fresh sample at most every ALIGNMENT_REFRESH_PLAYBACK_MS of playback, so the
 *   server can correct drift.
 * - Feature arrays are exactly `alignmentSampleSeconds * 40` long: longer ones are truncated, shorter ones
 *   (end of file) are zero-padded if at least half the expected length, otherwise dropped.
 */
import type { AlignmentSample } from '../contracts';
import { msToTicks } from '../util/env';
import type { CoreContext } from './context';

export const ALIGNMENT_PATH = 'SyncPlay/Hybrid/Alignment';
export const ALIGNMENT_MIN_PLAYBACK_MS = 10000;
export const ALIGNMENT_RETRY_DELAY_MS = 60000;
export const ALIGNMENT_MAX_ATTEMPTS = 3;
export const ALIGNMENT_REFRESH_PLAYBACK_MS = 10 * 60 * 1000;
export const ALIGNMENT_FRAME_RATE = 40;
const TICK_MS = 1000;

export type CaptureAlignment = (localStartMs: number, seconds: number) => Promise<number[] | null>;

export interface AlignmentHost {
    getCurrentPlaylistItemId(): string | null;
    isBuffering(): boolean;
}

/** Truncates / zero-pads SPFP1 features to `seconds * 40`; null when too short. */
export function normalizeFeatures(features: number[], seconds: number): number[] | null {
    const expected = Math.round(seconds * ALIGNMENT_FRAME_RATE);
    if (features.length >= expected) return features.slice(0, expected);
    if (features.length * 2 < expected) return null;
    const out = features.slice(0);
    while (out.length < expected) out.push(0);
    return out;
}

type Mode = 'initial' | 'refresh' | null;

export class AlignmentController {
    private itemId: string | null = null;
    private playedMs = 0;
    private playedSinceSampleMs = 0;
    private attemptsValue = 0;
    private refreshesValue = 0;
    private nextAttemptAt = 0;
    private inFlight = false;
    private timer: unknown = null;
    private lastTick = 0;

    constructor(
        private readonly ctx: CoreContext,
        private readonly capture: CaptureAlignment | undefined,
        private readonly host: AlignmentHost
    ) {}

    /** Attempts made while `NeedsAlignment` for the current item. */
    get attempts(): number {
        return this.attemptsValue;
    }

    /** Drift-refresh samples sent while `Aligned` for the current item. */
    get refreshes(): number {
        return this.refreshesValue;
    }

    /** Re-evaluates after a source status / item change. */
    update(): void {
        const itemId = this.host.getCurrentPlaylistItemId();
        if (itemId !== this.itemId) {
            this.itemId = itemId;
            this.playedMs = 0;
            this.playedSinceSampleMs = 0;
            this.attemptsValue = 0;
            this.refreshesValue = 0;
            this.nextAttemptAt = 0;
        }
        if (this.mode()) {
            this.startTicking();
        } else {
            this.stopTicking();
        }
    }

    stop(): void {
        this.stopTicking();
    }

    private mode(): Mode {
        if (!this.capture || !this.itemId) return null;
        const status = this.ctx.mapper.status;
        if (!status || status.PlaylistItemId !== this.itemId) return null;
        if (status.Status === 'NeedsAlignment') return this.attemptsValue < ALIGNMENT_MAX_ATTEMPTS ? 'initial' : null;
        if (status.Status === 'Aligned') return 'refresh';
        return null;
    }

    private currentStatus(): string | null {
        const status = this.ctx.mapper.status;
        return status && status.PlaylistItemId === this.itemId ? status.Status : null;
    }

    private startTicking(): void {
        if (this.timer !== null) return;
        this.lastTick = this.ctx.clock.now();
        this.arm();
    }

    private stopTicking(): void {
        if (this.timer !== null) {
            this.ctx.scheduler.clearTimeout(this.timer);
            this.timer = null;
        }
    }

    private arm(): void {
        this.timer = this.ctx.scheduler.setTimeout(() => {
            this.timer = null;
            this.tick();
            if (this.mode()) this.arm();
        }, TICK_MS);
    }

    private tick(): void {
        const now = this.ctx.clock.now();
        const elapsed = Math.max(0, Math.min(now - this.lastTick, 2 * TICK_MS));
        this.lastTick = now;
        const { player } = this.ctx;
        if (player.isPlaying() && !player.isBuffering() && !this.host.isBuffering()) {
            this.playedMs += elapsed;
            this.playedSinceSampleMs += elapsed;
        }
        if (this.inFlight) return;
        const mode = this.mode();
        if (mode === 'initial') {
            if (this.playedMs >= ALIGNMENT_MIN_PLAYBACK_MS && now >= this.nextAttemptAt) void this.attempt('initial');
        } else if (mode === 'refresh' && this.playedSinceSampleMs >= ALIGNMENT_REFRESH_PLAYBACK_MS) {
            void this.attempt('refresh');
        }
    }

    private async attempt(mode: Mode): Promise<void> {
        const capture = this.capture;
        const itemId = this.itemId;
        if (!capture || !itemId) return;
        this.inFlight = true;
        if (mode === 'initial') this.attemptsValue++;
        else this.refreshesValue++;
        this.playedSinceSampleMs = 0;
        const localStartMs = Math.max(0, this.ctx.player.getPositionMs());
        const seconds = this.ctx.settings.alignmentSampleSeconds;
        try {
            const raw = await capture(localStartMs, seconds);
            if (this.itemId !== itemId || this.currentStatus() !== (mode === 'initial' ? 'NeedsAlignment' : 'Aligned')) return;
            const features = raw ? normalizeFeatures(raw, seconds) : null;
            if (!features) {
                this.ctx.logger.warn('alignment capture returned no usable features');
                return;
            }
            const sample: AlignmentSample = {
                PlaylistItemId: itemId,
                Algorithm: 'SPFP1',
                FrameRate: 40,
                LocalStartTicks: msToTicks(localStartMs),
                Features: features
            };
            await this.ctx.transport.post(ALIGNMENT_PATH, sample);
        } catch (err) {
            this.ctx.logger.warn('alignment attempt failed', err);
        } finally {
            this.inFlight = false;
            this.nextAttemptAt = this.ctx.clock.now() + ALIGNMENT_RETRY_DELAY_MS;
        }
    }
}
