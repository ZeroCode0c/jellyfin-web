/**
 * Automatic audio alignment: when the own source status is `NeedsAlignment` and a capture function is
 * available, after 10 s of playback capture `alignmentSampleSeconds` from the current local position and
 * POST `SyncPlay/Hybrid/Alignment`. At most ALIGNMENT_MAX_ATTEMPTS attempts, 60 s apart, while still
 * `NeedsAlignment` for the same playlist item.
 */
import type { AlignmentSample } from '../contracts';
import { msToTicks } from '../util/env';
import type { CoreContext } from './context';

export const ALIGNMENT_PATH = 'SyncPlay/Hybrid/Alignment';
export const ALIGNMENT_MIN_PLAYBACK_MS = 10000;
export const ALIGNMENT_RETRY_DELAY_MS = 60000;
export const ALIGNMENT_MAX_ATTEMPTS = 3;
const TICK_MS = 1000;

export type CaptureAlignment = (localStartMs: number, seconds: number) => Promise<number[] | null>;

export interface AlignmentHost {
    getCurrentPlaylistItemId(): string | null;
    isBuffering(): boolean;
}

export class AlignmentController {
    private itemId: string | null = null;
    private playedMs = 0;
    private attemptsValue = 0;
    private nextAttemptAt = 0;
    private inFlight = false;
    private timer: unknown = null;
    private lastTick = 0;

    constructor(
        private readonly ctx: CoreContext,
        private readonly capture: CaptureAlignment | undefined,
        private readonly host: AlignmentHost
    ) {}

    get attempts(): number {
        return this.attemptsValue;
    }

    /** Re-evaluates after a source status / item change. */
    update(): void {
        const itemId = this.host.getCurrentPlaylistItemId();
        if (itemId !== this.itemId) {
            this.itemId = itemId;
            this.playedMs = 0;
            this.attemptsValue = 0;
            this.nextAttemptAt = 0;
        }
        if (this.needsAlignment() && this.attemptsValue < ALIGNMENT_MAX_ATTEMPTS) {
            this.startTicking();
        } else {
            this.stopTicking();
        }
    }

    stop(): void {
        this.stopTicking();
    }

    private needsAlignment(): boolean {
        if (!this.capture || !this.itemId) return false;
        const status = this.ctx.mapper.status;
        return !!status && status.Status === 'NeedsAlignment' && status.PlaylistItemId === this.itemId;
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
            if (this.needsAlignment() && this.attemptsValue < ALIGNMENT_MAX_ATTEMPTS) this.arm();
        }, TICK_MS);
    }

    private tick(): void {
        const now = this.ctx.clock.now();
        const elapsed = Math.min(now - this.lastTick, 2 * TICK_MS);
        this.lastTick = now;
        const { player } = this.ctx;
        if (player.isPlaying() && !player.isBuffering() && !this.host.isBuffering()) {
            this.playedMs += Math.max(0, elapsed);
        }
        if (this.playedMs >= ALIGNMENT_MIN_PLAYBACK_MS && !this.inFlight
            && now >= this.nextAttemptAt && this.attemptsValue < ALIGNMENT_MAX_ATTEMPTS && this.needsAlignment()) {
            void this.attempt();
        }
    }

    private async attempt(): Promise<void> {
        const capture = this.capture;
        const itemId = this.itemId;
        if (!capture || !itemId) return;
        this.inFlight = true;
        this.attemptsValue++;
        const localStartMs = Math.max(0, this.ctx.player.getPositionMs());
        const seconds = this.ctx.settings.alignmentSampleSeconds;
        try {
            const features = await capture(localStartMs, seconds);
            if (this.itemId !== itemId || !this.needsAlignment()) return;
            if (!features || !features.length) {
                this.ctx.logger.warn('alignment capture returned no features');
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
