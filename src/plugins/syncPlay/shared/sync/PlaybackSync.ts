/**
 * Port of core/PlaybackCore.js for Hybrid SyncPlay.
 *
 * Every position handled here is in CONTENT time (ms); the SourceMapper converts to/from the
 * local file only when talking to the player. Scheduling uses the injectable Clock/Scheduler.
 *
 * Differences with the classic core:
 *  - `Sync` commands only replace the reference (with `Unpause` semantics); nothing is rescheduled;
 *  - the leader never drift-corrects (it is the reference) but obeys Pause/Unpause/Seek/Stop;
 *  - SkipToSync threshold = max(minDelaySkipToSyncMs, own ToleranceMs);
 *  - the base playback rate is 1/Scale so that content time advances at 1x;
 *  - drift correction is always enabled (classic defaults `enableSyncCorrection` to false).
 */
import type { Clock, Logger, Scheduler, SendCommand, SendCommandType, SyncPlayer, SyncSettings } from '../contracts';
import type { TimeReference } from '../time/TimeSync';
import { parseDateMs, ticksToMs } from '../util/env';
import type { SourceMapper } from './SourceMapper';

/** A SendCommand with parsed dates and content-time position in ms. */
export interface PlaybackCommand {
    command: SendCommandType;
    whenServerMs: number;
    /** Content position in ms, null when the server sent none. */
    positionMs: number | null;
    playlistItemId: string;
    emittedAtMs: number;
    /** True when this reference comes from a `Sync` command. */
    fromSync?: boolean;
}

export function parseCommand(cmd: SendCommand): PlaybackCommand {
    const ticks: unknown = cmd.PositionTicks;
    const hasTicks = typeof ticks === 'number' || (typeof ticks === 'string' && ticks !== '');
    return {
        command: cmd.Command,
        whenServerMs: parseDateMs(cmd.When),
        positionMs: hasTicks ? ticksToMs(Number(ticks)) : null,
        playlistItemId: cmd.PlaylistItemId,
        emittedAtMs: parseDateMs(cmd.EmittedAt)
    };
}

/** What PlaybackSync needs from its owner. */
export interface PlaybackSyncHost {
    getCurrentPlaylistItemId(): string | null;
    isLeader(): boolean;
    /** Own adaptive tolerance (HybridState), 0 when unknown. */
    getToleranceMs(): number;
    /** True while the member is reported as buffering. */
    isBuffering(): boolean;
    /** Sends `SyncPlay/Ready` with the current position. */
    reportReady(): void;
    /** Called when a Stop command is executed. */
    onStop(): void;
    onDiff(diffMs: number): void;
    onSyncAction(action: string): void;
}

export interface PlaybackSyncDeps {
    player: SyncPlayer;
    time: TimeReference;
    mapper: SourceMapper;
    clock: Clock;
    scheduler: Scheduler;
    settings: SyncSettings;
    host: PlaybackSyncHost;
    logger: Logger;
}

export const SYNC_ACTION_NONE = 'None';
const MIN_SPEED = 0.2;

export class PlaybackSync {
    private lastCommandValue: PlaybackCommand | null = null;
    private scheduledHandle: unknown = null;
    private syncHandle: unknown = null;
    private syncEnabledValue = false;
    private lastSyncTime = -Infinity;
    private syncAttempts = 0;
    private lastDiff: number | null = null;
    private rate = 1;
    private speedActive = false;

    private readonly player: SyncPlayer;
    private readonly time: TimeReference;
    private readonly mapper: SourceMapper;
    private readonly clock: Clock;
    private readonly scheduler: Scheduler;
    private readonly settings: SyncSettings;
    private readonly host: PlaybackSyncHost;
    private readonly logger: Logger;

    constructor(deps: PlaybackSyncDeps) {
        this.player = deps.player;
        this.time = deps.time;
        this.mapper = deps.mapper;
        this.clock = deps.clock;
        this.scheduler = deps.scheduler;
        this.settings = deps.settings;
        this.host = deps.host;
        this.logger = deps.logger;
    }

    get lastCommand(): PlaybackCommand | null {
        return this.lastCommandValue;
    }

    get syncEnabled(): boolean {
        return this.syncEnabledValue;
    }

    /** Last measured `reference - local` difference in content ms, null if none yet. */
    get lastDiffMs(): number | null {
        return this.lastDiff;
    }

    /** Current local playback rate as set by the core. */
    get playbackRate(): number {
        return this.rate;
    }

    /** Content rate = local rate * Scale. */
    get contentRate(): number {
        return this.rate * this.mapper.scale;
    }

    /** Current content position of the local player. */
    getContentPositionMs(): number {
        return this.mapper.toContent(this.player.getPositionMs());
    }

    /** Estimates the reference content position now (Unpause semantics), or null. */
    estimateReferenceMs(nowLocal = this.clock.now()): number | null {
        const cmd = this.lastCommandValue;
        if (!cmd || cmd.positionMs === null) return null;
        if (cmd.command !== 'Unpause') return cmd.positionMs;
        return this.estimateCurrent(cmd.positionMs, cmd.whenServerMs, nowLocal);
    }

    /** Extrapolates a content position given at server time `whenServerMs` to `nowLocal`. */
    estimateCurrent(positionMs: number, whenServerMs: number, nowLocal = this.clock.now()): number {
        return positionMs + (this.time.localToServer(nowLocal) - whenServerMs);
    }

    async applyCommand(raw: SendCommand | PlaybackCommand): Promise<void> {
        const cmd = isParsed(raw) ? raw : parseCommand(raw);

        if (cmd.command === 'Sync') {
            this.applySync(cmd);
            return;
        }

        const last = this.lastCommandValue;
        if (last && !last.fromSync
            && last.whenServerMs === cmd.whenServerMs
            && last.positionMs === cmd.positionMs
            && last.command === cmd.command
            && last.playlistItemId === cmd.playlistItemId) {
            await this.handleDuplicate(cmd);
            return;
        }

        this.lastCommandValue = cmd;

        switch (cmd.command) {
            case 'Unpause':
                this.scheduleUnpause(cmd.whenServerMs, cmd.positionMs);
                break;
            case 'Pause':
                this.schedulePause(cmd.whenServerMs, cmd.positionMs);
                break;
            case 'Stop':
                this.scheduleStop(cmd.whenServerMs);
                break;
            case 'Seek':
                this.scheduleSeek(cmd.whenServerMs, cmd.positionMs);
                break;
            default:
                this.logger.error('unknown command', cmd);
                break;
        }
    }

    private applySync(cmd: PlaybackCommand): void {
        if (cmd.positionMs === null || !isFinite(cmd.whenServerMs)) return;
        this.lastCommandValue = { ...cmd, command: 'Unpause', fromSync: true };
        // Recover drift correction if nothing is pending (e.g. sync disabled after a leader change).
        if (!this.syncEnabledValue && this.scheduledHandle === null && this.syncHandle === null && !this.host.isLeader()) {
            this.syncEnabledValue = true;
        }
    }

    private async handleDuplicate(cmd: PlaybackCommand): Promise<void> {
        const whenLocal = this.time.serverToLocal(cmd.whenServerMs);
        if (whenLocal > this.clock.now()) {
            this.logger.debug('duplicate command already scheduled', cmd);
            return;
        }
        const position = this.getContentPositionMs();
        const isPlaying = this.player.isPlaying();
        const atPosition = cmd.positionMs === null || Math.abs(position - cmd.positionMs) < 1;
        switch (cmd.command) {
            case 'Unpause':
                if (!isPlaying) this.scheduleUnpause(cmd.whenServerMs, cmd.positionMs);
                break;
            case 'Pause':
                if (isPlaying || !atPosition) this.schedulePause(cmd.whenServerMs, cmd.positionMs);
                break;
            case 'Stop':
                if (isPlaying) this.scheduleStop(cmd.whenServerMs);
                break;
            case 'Seek':
                if (isPlaying || !atPosition) {
                    // Force a real seek: the server tolerates a range when the client reports Ready.
                    // eslint-disable-next-line sonarjs/pseudo-random
                    const jitter = Math.round((Math.random() - 0.5) * 100);
                    this.scheduleSeek(cmd.whenServerMs, cmd.positionMs === null ? null : cmd.positionMs + jitter);
                } else {
                    this.host.reportReady();
                }
                break;
            default:
                break;
        }
        await Promise.resolve();
    }

    scheduleUnpause(whenServerMs: number, positionMs: number | null): void {
        this.clearScheduledCommand();
        const enableSyncAfter = this.settings.maxDelaySpeedToSyncMs / 2;
        const now = this.clock.now();
        const whenLocal = this.time.serverToLocal(whenServerMs);

        if (whenLocal > now) {
            const delay = whenLocal - now;
            if (positionMs !== null && Math.abs(this.getContentPositionMs() - positionMs) > this.settings.minDelaySkipToSyncMs) {
                void this.seekContent(positionMs);
            }
            this.scheduledHandle = this.scheduler.setTimeout(() => {
                this.scheduledHandle = null;
                void this.safe(this.player.play(), 'play');
                this.enableSyncLater(enableSyncAfter);
            }, delay);
            this.logger.debug('scheduled unpause in', delay, 'ms');
        } else {
            void this.unpauseLate(whenServerMs, positionMs);
            this.enableSyncLater(enableSyncAfter);
        }
    }

    private async unpauseLate(whenServerMs: number, positionMs: number | null): Promise<void> {
        await this.safe(this.player.play(), 'play');
        if (positionMs !== null) {
            // Re-estimate after play() resolved, it may take a while.
            await this.seekContent(this.estimateCurrent(positionMs, whenServerMs));
        }
    }

    schedulePause(whenServerMs: number, positionMs: number | null): void {
        this.clearScheduledCommand();
        const run = async () => {
            await this.safe(this.player.pause(), 'pause');
            if (positionMs !== null) await this.seekContent(positionMs);
        };
        this.runAt(whenServerMs, run, 'pause');
    }

    scheduleStop(whenServerMs: number): void {
        this.clearScheduledCommand();
        const run = async () => {
            await this.safe(this.player.pause(), 'pause');
            this.lastCommandValue = null;
            this.host.onStop();
        };
        this.runAt(whenServerMs, run, 'stop');
    }

    scheduleSeek(whenServerMs: number, positionMs: number | null): void {
        this.clearScheduledCommand();
        const run = async () => {
            await this.safe(this.player.pause(), 'pause');
            if (positionMs !== null) await this.seekContent(positionMs);
            this.host.reportReady();
        };
        this.runAt(whenServerMs, run, 'seek');
    }

    private runAt(whenServerMs: number, run: () => Promise<void>, label: string): void {
        const now = this.clock.now();
        const whenLocal = this.time.serverToLocal(whenServerMs);
        if (whenLocal > now) {
            this.scheduledHandle = this.scheduler.setTimeout(() => {
                this.scheduledHandle = null;
                void run();
            }, whenLocal - now);
            this.logger.debug('scheduled', label, 'in', whenLocal - now, 'ms');
        } else {
            void run();
        }
    }

    /** Clears scheduled commands and any running sync correction. */
    clearScheduledCommand(): void {
        if (this.scheduledHandle !== null) {
            this.scheduler.clearTimeout(this.scheduledHandle);
            this.scheduledHandle = null;
        }
        this.clearSyncTimer();
        this.syncEnabledValue = false;
        this.resetRate();
    }

    /** Called when the local member becomes / stops being the leader. */
    setLeader(isLeader: boolean): void {
        this.clearSyncTimer();
        this.resetRate();
        this.syncEnabledValue = false;
        if (!isLeader && this.lastCommandValue && this.lastCommandValue.command === 'Unpause') {
            this.enableSyncLater(this.settings.maxDelaySpeedToSyncMs / 2);
        }
    }

    /** Called when the source mapping changed (scale may change the base rate). */
    onMappingChanged(): void {
        if (!this.speedActive) this.resetRate();
    }

    /** Forgets every command (item change, leave). */
    reset(): void {
        if (this.scheduledHandle !== null) {
            this.scheduler.clearTimeout(this.scheduledHandle);
            this.scheduledHandle = null;
        }
        this.clearSyncTimer();
        this.syncEnabledValue = false;
        this.lastCommandValue = null;
        this.lastDiff = null;
        this.syncAttempts = 0;
        this.resetRate();
    }

    /** Drift correction; call on every player `timeupdate`. */
    syncPlaybackTime(): void {
        const cmd = this.lastCommandValue;
        if (!cmd || cmd.command !== 'Unpause' || cmd.positionMs === null) return;
        if (this.host.isBuffering() || this.player.isBuffering()) return;
        if (cmd.playlistItemId !== this.host.getCurrentPlaylistItemId()) return;

        if (this.host.isLeader()) {
            // The leader is the reference.
            this.lastDiff = 0;
            this.host.onDiff(0);
            return;
        }

        const now = this.clock.now();
        const reference = this.estimateCurrent(cmd.positionMs, cmd.whenServerMs, now);
        const diffMs = reference - this.getContentPositionMs();
        this.lastDiff = diffMs;
        this.host.onDiff(diffMs);

        const threshold = this.settings.maxDelaySpeedToSyncMs;
        if (now - this.lastSyncTime < threshold / 2) return;
        this.lastSyncTime = now;

        if (!this.syncEnabledValue || !this.player.isPlaying()) return;

        const absDiff = Math.abs(diffMs);
        const skipThreshold = Math.max(this.settings.minDelaySkipToSyncMs, this.host.getToleranceMs() || 0);

        if (this.player.capabilities.playbackRate && this.settings.useSpeedToSync
            && absDiff >= this.settings.minDelaySpeedToSyncMs && absDiff < this.settings.maxDelaySpeedToSyncMs) {
            let duration = this.settings.speedToSyncDurationMs;
            if (diffMs <= -duration * MIN_SPEED) {
                duration = absDiff / (1 - MIN_SPEED);
            }
            const speed = 1 + diffMs / duration;
            this.setRate(this.mapper.baseRate * speed);
            this.speedActive = true;
            this.syncEnabledValue = false;
            this.syncAttempts++;
            this.host.onSyncAction(`SpeedToSync (x${speed.toFixed(2)})`);
            this.syncHandle = this.scheduler.setTimeout(() => {
                this.syncHandle = null;
                this.speedActive = false;
                this.resetRate();
                this.syncEnabledValue = true;
                this.host.onSyncAction(SYNC_ACTION_NONE);
            }, duration);
        } else if (this.settings.useSkipToSync && absDiff >= skipThreshold) {
            void this.seekContent(reference);
            this.syncEnabledValue = false;
            this.syncAttempts++;
            this.host.onSyncAction(`SkipToSync (${this.syncAttempts})`);
            this.syncHandle = this.scheduler.setTimeout(() => {
                this.syncHandle = null;
                this.syncEnabledValue = true;
                this.host.onSyncAction(SYNC_ACTION_NONE);
            }, threshold / 2);
        } else {
            if (this.syncAttempts > 0) {
                this.logger.debug('playback synced after', this.syncAttempts, 'attempts');
            }
            this.syncAttempts = 0;
        }
    }

    private enableSyncLater(ms: number): void {
        this.clearSyncTimer();
        this.syncHandle = this.scheduler.setTimeout(() => {
            this.syncHandle = null;
            this.syncEnabledValue = true;
        }, ms);
    }

    private clearSyncTimer(): void {
        if (this.syncHandle !== null) {
            this.scheduler.clearTimeout(this.syncHandle);
            this.syncHandle = null;
        }
        if (this.speedActive) {
            this.speedActive = false;
            this.host.onSyncAction(SYNC_ACTION_NONE);
        }
    }

    private resetRate(): void {
        this.setRate(this.mapper.baseRate);
    }

    private setRate(rate: number): void {
        if (!this.player.capabilities.playbackRate) {
            this.rate = 1;
            return;
        }
        if (rate === this.rate) return;
        this.rate = rate;
        this.player.setPlaybackRate(rate);
    }

    private async seekContent(contentMs: number): Promise<void> {
        const local = Math.max(0, this.mapper.toLocal(contentMs));
        await this.safe(this.player.seek(local), 'seek');
    }

    private async safe(p: Promise<void>, label: string): Promise<void> {
        try {
            await p;
        } catch (err) {
            this.logger.warn('player', label, 'failed', err);
        }
    }
}

function isParsed(raw: SendCommand | PlaybackCommand): raw is PlaybackCommand {
    return 'whenServerMs' in raw;
}
