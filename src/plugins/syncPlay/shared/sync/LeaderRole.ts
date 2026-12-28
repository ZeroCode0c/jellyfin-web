/**
 * Leader duties: while this member is the leader and the group is Playing, POST
 * `SyncPlay/Hybrid/Heartbeat` every `heartbeatIntervalMs` and immediately on player
 * `playing`/`pause`/`waiting`/`seeked`. Positions are content ticks, `When` is server time.
 */
import type { GroupStateType, LeaderHeartbeat } from '../contracts';
import { Interval, msToTicks, toIso } from '../util/env';
import type { CoreContext } from './context';

export const HEARTBEAT_PATH = 'SyncPlay/Hybrid/Heartbeat';

export interface LeaderRoleHost {
    isLeader(): boolean;
    getEpoch(): number;
    getGroupState(): GroupStateType | null;
    getCurrentPlaylistItemId(): string | null;
    /** Content position of the local player in ms. */
    getContentPositionMs(): number;
    /** Content playback rate (local rate x Scale). */
    getContentRate(): number;
    isBuffering(): boolean;
}

export class LeaderRole {
    private readonly timer: Interval;
    private sent = 0;

    constructor(private readonly ctx: CoreContext, private readonly host: LeaderRoleHost) {
        this.timer = new Interval(ctx.scheduler, () => ctx.settings.heartbeatIntervalMs, () => this.sendHeartbeat());
    }

    /** Number of heartbeats posted (stats/tests). */
    get heartbeatsSent(): number {
        return this.sent;
    }

    get isActive(): boolean {
        return this.host.isLeader() && this.host.getGroupState() === 'Playing';
    }

    /** Re-evaluates whether the periodic heartbeat must run. Call on leader/state changes. */
    update(): void {
        if (this.isActive) {
            if (!this.timer.isRunning) this.timer.start(true);
        } else {
            this.timer.stop();
        }
    }

    /** Immediate heartbeat on player events. */
    onPlayerEvent(): void {
        if (this.isActive) this.sendHeartbeat();
    }

    stop(): void {
        this.timer.stop();
    }

    buildHeartbeat(): LeaderHeartbeat | null {
        const playlistItemId = this.host.getCurrentPlaylistItemId();
        if (!playlistItemId) return null;
        const { player, time, clock } = this.ctx;
        return {
            Epoch: this.host.getEpoch(),
            PlaylistItemId: playlistItemId,
            PositionTicks: msToTicks(Math.max(0, this.host.getContentPositionMs())),
            When: toIso(time.localToServer(clock.now())),
            IsPlaying: player.isPlaying() && !this.host.isBuffering() && !player.isBuffering(),
            PlaybackRate: this.host.getContentRate()
        };
    }

    sendHeartbeat(): void {
        if (!this.isActive) return;
        const hb = this.buildHeartbeat();
        if (!hb) return;
        this.sent++;
        this.ctx.transport.post(HEARTBEAT_PATH, hb).catch((err: unknown) => {
            this.ctx.logger.debug('heartbeat failed', err);
        });
    }
}
