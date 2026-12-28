/**
 * Buffering/Ready/Ping/Metrics reporting.
 */
import type { MemberMetrics, SyncClientKind } from '../contracts';
import { Interval, msToTicks, toIso } from '../util/env';
import { BUFFERING_WINDOW_MS, type CoreContext } from './context';

export const BUFFERING_PATH = 'SyncPlay/Buffering';
export const READY_PATH = 'SyncPlay/Ready';
export const PING_PATH = 'SyncPlay/Ping';
export const METRICS_PATH = 'SyncPlay/Hybrid/Metrics';

/** Body of SyncPlay/Buffering and SyncPlay/Ready. */
export interface PlaybackReport {
    When: string;
    PositionTicks: number;
    IsPlaying: boolean;
    PlaylistItemId: string;
}

export interface ReportingHost {
    /** True once the member is in a group (posts are skipped otherwise). */
    isJoined(): boolean;
    getCurrentPlaylistItemId(): string | null;
    getContentPositionMs(): number;
    /** True while media is being (re)loaded: buffering then is expected and not reported. */
    isLoading(): boolean;
}

export class PlaybackReporter {
    private bufferingTimer: unknown = null;
    private reportedBuffering = false;
    private readonly bufferingEvents: number[] = [];

    constructor(private readonly ctx: CoreContext, private readonly host: ReportingHost) {}

    /** True after a Buffering report and until the matching Ready. */
    get isBuffering(): boolean {
        return this.reportedBuffering;
    }

    /** Buffering events reported in the last 10 minutes. */
    get bufferingEventCount(): number {
        this.pruneEvents();
        return this.bufferingEvents.length;
    }

    buildReport(): PlaybackReport | null {
        const playlistItemId = this.host.getCurrentPlaylistItemId();
        if (!playlistItemId) return null;
        const { player, time, clock } = this.ctx;
        return {
            When: toIso(time.localToServer(clock.now())),
            PositionTicks: msToTicks(Math.max(0, this.host.getContentPositionMs())),
            IsPlaying: player.isPlaying(),
            PlaylistItemId: playlistItemId
        };
    }

    sendBuffering(): void {
        this.send(BUFFERING_PATH);
    }

    sendReady(): void {
        this.send(READY_PATH);
    }

    /** Player `waiting`: reports Buffering if it lasts more than `bufferingThresholdMs`. */
    onWaiting(): void {
        if (this.reportedBuffering || this.bufferingTimer !== null) return;
        this.bufferingTimer = this.ctx.scheduler.setTimeout(() => {
            this.bufferingTimer = null;
            if (!this.ctx.player.isBuffering() || this.host.isLoading()) return;
            this.reportedBuffering = true;
            this.bufferingEvents.push(this.ctx.clock.now());
            this.sendBuffering();
        }, this.ctx.settings.bufferingThresholdMs);
    }

    /** Player `playing`: clears pending buffering and reports Ready after a reported Buffering. */
    onPlaying(): void {
        this.cancelPending();
        if (this.reportedBuffering) {
            this.reportedBuffering = false;
            this.sendReady();
        }
    }

    /** Forget buffering state (item change). */
    reset(): void {
        this.cancelPending();
        this.reportedBuffering = false;
    }

    private cancelPending(): void {
        if (this.bufferingTimer !== null) {
            this.ctx.scheduler.clearTimeout(this.bufferingTimer);
            this.bufferingTimer = null;
        }
    }

    private send(path: string): void {
        if (!this.host.isJoined()) return;
        const body = this.buildReport();
        if (!body) return;
        this.ctx.transport.post(path, body).catch((err: unknown) => {
            this.ctx.logger.warn(path, 'failed', err);
        });
    }

    private pruneEvents(): void {
        const limit = this.ctx.clock.now() - BUFFERING_WINDOW_MS;
        while (this.bufferingEvents.length && this.bufferingEvents[0] < limit) {
            this.bufferingEvents.shift();
        }
    }
}

export interface MetricsHost {
    isJoined(): boolean;
    isTimeReady(): boolean;
    getBufferingEvents(): number;
    getLastDiffMs(): number | null;
    onBattery?(): boolean | null;
}

export class MetricsReporter {
    private readonly timer: Interval;

    constructor(
        private readonly ctx: CoreContext,
        private readonly clientKind: SyncClientKind,
        private readonly host: MetricsHost
    ) {
        this.timer = new Interval(ctx.scheduler, () => ctx.settings.metricsIntervalMs, () => this.send());
    }

    start(): void {
        this.timer.start();
    }

    stop(): void {
        this.timer.stop();
    }

    build(): MemberMetrics {
        const { time, player } = this.ctx;
        const diff = this.host.getLastDiffMs();
        let onBattery: boolean | null = null;
        if (this.host.onBattery) {
            try {
                onBattery = this.host.onBattery();
            } catch {
                onBattery = null;
            }
        }
        return {
            RttMs: Math.round(time.rttMs),
            JitterMs: Math.round(time.jitterMs * 10) / 10,
            BufferingEvents: this.host.getBufferingEvents(),
            SupportsPlaybackRate: player.capabilities.playbackRate,
            PreciseSeek: player.capabilities.preciseSeek,
            ClientKind: this.clientKind,
            OnBattery: onBattery,
            PlaybackDiffMs: diff === null ? null : Math.round(Math.abs(diff))
        };
    }

    send(): void {
        if (!this.host.isJoined() || !this.host.isTimeReady()) return;
        this.ctx.transport.post(METRICS_PATH, this.build()).catch((err: unknown) => {
            this.ctx.logger.debug('metrics failed', err);
        });
    }

    /** Posts the classic SyncPlay/Ping (half round trip, ms). */
    sendPing(pingMs: number): void {
        if (!this.host.isJoined()) return;
        this.ctx.transport.post(PING_PATH, { Ping: Math.round(pingMs) }).catch((err: unknown) => {
            this.ctx.logger.debug('ping failed', err);
        });
    }
}
