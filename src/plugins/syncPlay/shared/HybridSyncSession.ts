/**
 * Hybrid SyncPlay client core. Environment independent: the host injects a Transport, a SyncPlayer and a
 * MediaLoader (browser: apiClient/FetchTransport + <video>; mpv: FetchTransport + JSON IPC).
 *
 * Call `start()` before (or after) joining the group: it listens to WebSocket messages and, when the
 * member is already in a group, bootstraps from `GET SyncPlay/Hybrid/State` and `GET SyncPlay/Hybrid/Content`.
 */
import type {
    ContentDescriptor, GroupInfoDto, GroupStateType, GroupStateUpdate, GroupUpdate, HybridGroupState,
    HybridSessionEvents, HybridSessionOptions, HybridSyncSessionApi, InboundMessage, LeaderInfo,
    MediaSourceKind, MediaSourceRequest, MemberSourceStatus, PlayerEvent, PlayQueueUpdate, SendCommand,
    SourceDeclaration, SyncPlayQueueItem
} from './contracts';
import { TimeSync } from './time/TimeSync';
import { AlignmentController } from './sync/AlignmentController';
import type { CoreContext } from './sync/context';
import { LeaderRole } from './sync/LeaderRole';
import { parseCommand, PlaybackSync, type PlaybackCommand } from './sync/PlaybackSync';
import { MetricsReporter, PlaybackReporter } from './sync/Reporting';
import { SourceMapper } from './sync/SourceMapper';
import { Emitter } from './util/Emitter';
import { consoleLogger, msToTicks, parseDateMs, resolveSettings, systemClock, systemScheduler, ticksToMs } from './util/env';

export const SOURCE_PATH = 'SyncPlay/Hybrid/Source';
export const STATE_PATH = 'SyncPlay/Hybrid/State';
export const CONTENT_PATH = 'SyncPlay/Hybrid/Content';
export const MANUAL_OFFSET_PATH = 'SyncPlay/Hybrid/ManualOffset';
/** Followers request the next item this long after `ended` if the leader did not. */
export const FOLLOWER_ENDED_GRACE_MS = 3000;

const RELOAD_REASONS = ['NewPlaylist', 'SetCurrentItem', 'NextItem', 'PreviousItem'];

/** Compares server ids ignoring case and dashes (Guid "N" vs "D" formats). */
export function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
    if (!a || !b) return false;
    return a.replace(/-/g, '').toLowerCase() === b.replace(/-/g, '').toLowerCase();
}

export class HybridSyncSession implements HybridSyncSessionApi {
    readonly timeSync: TimeSync;
    readonly mapper = new SourceMapper();
    readonly playback: PlaybackSync;
    readonly leaderRole: LeaderRole;
    readonly reporter: PlaybackReporter;
    readonly metrics: MetricsReporter;
    readonly alignment: AlignmentController;

    private readonly ctx: CoreContext;
    private readonly options: HybridSessionOptions;
    private readonly emitter = new Emitter<HybridSessionEvents>();
    private unsubscribers: Array<() => void> = [];
    private started = false;

    private groupIdValue: string | null = null;
    private joinedAtMs: number | null = null;
    private stateValue: HybridGroupState | null = null;
    private leaderValue: LeaderInfo | null = null;
    private groupState: GroupStateType | null = null;
    private toleranceMs = 0;
    private queueValue: PlayQueueUpdate | null = null;
    private queueLastUpdateMs = 0;
    private contentValue: ContentDescriptor[] = [];
    private currentItemId: string | null = null;
    private declaredKind: MediaSourceKind | null = null;
    private loading = false;
    private loadGeneration = 0;
    private lastGroupCommand: PlaybackCommand | null = null;
    private queuedCommand: SendCommand | null = null;
    private wasLeader = false;
    private endedTimer: unknown = null;
    private lastDiff: number | null = null;
    private lastSyncAction = 'None';

    constructor(options: HybridSessionOptions) {
        this.options = options;
        const clock = options.clock || systemClock;
        const scheduler = options.scheduler || systemScheduler;
        const logger = options.logger || consoleLogger;
        this.timeSync = new TimeSync(options.transport, scheduler, logger, clock);
        this.ctx = {
            transport: options.transport,
            player: options.player,
            time: this.timeSync,
            mapper: this.mapper,
            clock,
            scheduler,
            settings: resolveSettings(options.settings),
            logger
        };

        const activeItem = () => this.activeItemId;
        this.reporter = new PlaybackReporter(this.ctx, {
            isJoined: () => this.isJoined,
            getCurrentPlaylistItemId: activeItem,
            getContentPositionMs: () => this.playback.getContentPositionMs(),
            isLoading: () => this.loading
        });
        this.playback = new PlaybackSync({
            ...this.ctx,
            time: this.timeSync,
            host: {
                getCurrentPlaylistItemId: activeItem,
                isLeader: () => this.isLeader,
                getToleranceMs: () => this.toleranceMs,
                isBuffering: () => this.reporter.isBuffering,
                reportReady: () => this.reporter.sendReady(),
                onStop: () => this.onStopCommand(),
                onDiff: (ms) => {
                    this.lastDiff = ms;
                    this.emitter.emit('diff', ms);
                },
                onSyncAction: (action) => {
                    this.lastSyncAction = action;
                    this.emitter.emit('syncAction', action);
                }
            }
        });
        this.leaderRole = new LeaderRole(this.ctx, {
            isLeader: () => this.isLeader,
            getEpoch: () => (this.leaderValue ? this.leaderValue.Epoch : 0),
            getGroupState: () => this.groupState,
            getCurrentPlaylistItemId: activeItem,
            getContentPositionMs: () => this.playback.getContentPositionMs(),
            getContentRate: () => this.playback.contentRate,
            isBuffering: () => this.reporter.isBuffering
        });
        this.metrics = new MetricsReporter(this.ctx, options.clientKind, {
            isJoined: () => this.isJoined,
            isTimeReady: () => this.timeSync.isReady,
            getBufferingEvents: () => this.reporter.bufferingEventCount,
            getLastDiffMs: () => this.lastDiff,
            onBattery: options.onBattery
        });
        this.alignment = new AlignmentController(
            this.ctx,
            options.captureAlignment ? (start, seconds) => options.captureAlignment!(start, seconds) : undefined,
            {
                getCurrentPlaylistItemId: activeItem,
                isBuffering: () => this.reporter.isBuffering
            }
        );
    }

    // ---------- getters ----------

    get isLeader(): boolean {
        return !!this.leaderValue && sameId(this.leaderValue.SessionId, this.ctx.transport.getSessionId());
    }

    get state(): HybridGroupState | null {
        return this.stateValue;
    }

    get leader(): LeaderInfo | null {
        return this.leaderValue;
    }

    get groupId(): string | null {
        return this.groupIdValue;
    }

    get isJoined(): boolean {
        return this.groupIdValue !== null;
    }

    get groupStateType(): GroupStateType | null {
        return this.groupState;
    }

    get queue(): PlayQueueUpdate | null {
        return this.queueValue;
    }

    get content(): ContentDescriptor[] {
        return this.contentValue.slice(0);
    }

    /** Playlist item whose media is loaded (or loading). */
    get currentPlaylistItemId(): string | null {
        return this.currentItemId;
    }

    get currentContent(): ContentDescriptor | null {
        return this.findContent(this.currentItemId);
    }

    get sourceStatus(): MemberSourceStatus | null {
        return this.mapper.status;
    }

    get declaredSourceKind(): MediaSourceKind | null {
        return this.declaredKind;
    }

    get isLoading(): boolean {
        return this.loading;
    }

    get lastDiffMs(): number | null {
        return this.lastDiff;
    }

    get syncAction(): string {
        return this.lastSyncAction;
    }

    /** Content position of the local player in ms. */
    get contentPositionMs(): number {
        return this.playback.getContentPositionMs();
    }

    get stats(): { offsetMs: number; rttMs: number; jitterMs: number; diffMs: number | null; toleranceMs: number; syncAction: string } {
        return {
            offsetMs: this.timeSync.offsetMs,
            rttMs: this.timeSync.rttMs,
            jitterMs: this.timeSync.jitterMs,
            diffMs: this.lastDiff,
            toleranceMs: this.toleranceMs,
            syncAction: this.lastSyncAction
        };
    }

    private get activeItemId(): string | null {
        return this.loading ? null : this.currentItemId;
    }

    on<K extends keyof HybridSessionEvents>(event: K, cb: (payload: HybridSessionEvents[K]) => void): () => void {
        return this.emitter.on(event, cb);
    }

    // ---------- lifecycle ----------

    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;
        const { transport, player } = this.options;

        this.unsubscribers.push(transport.onMessage((msg) => this.onMessage(msg)));
        const bind = (event: PlayerEvent, cb: () => void) => this.unsubscribers.push(player.on(event, cb));
        bind('timeupdate', () => this.playback.syncPlaybackTime());
        bind('playing', () => {
            this.reporter.onPlaying();
            this.leaderRole.onPlayerEvent();
        });
        bind('pause', () => this.leaderRole.onPlayerEvent());
        bind('waiting', () => {
            this.reporter.onWaiting();
            this.leaderRole.onPlayerEvent();
        });
        bind('seeked', () => this.leaderRole.onPlayerEvent());
        bind('ended', () => this.onEnded());
        bind('error', () => this.emitter.emit('error', new Error('Player error')));

        let firstUpdate = true;
        this.unsubscribers.push(this.timeSync.on('update', (u) => {
            this.metrics.sendPing(u.pingMs);
            if (firstUpdate) {
                firstUpdate = false;
                this.metrics.send();
            }
            const queued = this.queuedCommand;
            this.queuedCommand = null;
            if (queued) this.handleCommand(queued);
        }));

        this.timeSync.start();
        this.metrics.start();

        // Bootstrap when the member already is in a group.
        const ok = await this.refreshState();
        if (ok && this.started) {
            await this.refreshContent();
            if (!this.queueValue && !this.currentItemId) {
                const playing = this.contentValue.filter(c => c.IsPlaying)[0];
                if (playing) void this.loadItem({ ItemId: playing.ItemId, PlaylistItemId: playing.PlaylistItemId }, 0);
            }
        }
    }

    stop(): Promise<void> {
        this.started = false;
        for (const unsub of this.unsubscribers) unsub();
        this.unsubscribers = [];
        this.timeSync.stop();
        this.metrics.stop();
        this.leaderRole.stop();
        this.alignment.stop();
        this.playback.reset();
        this.reporter.reset();
        this.clearEndedTimer();
        this.loadGeneration++;
        this.loading = false;
        return Promise.resolve();
    }

    // ---------- group requests ----------

    joinGroup(groupId: string): Promise<void> {
        return this.post('SyncPlay/Join', { GroupId: groupId });
    }

    leaveGroup(): Promise<void> {
        return this.post('SyncPlay/Leave');
    }

    requestPause(): Promise<void> {
        return this.post('SyncPlay/Pause');
    }

    requestUnpause(): Promise<void> {
        return this.post('SyncPlay/Unpause');
    }

    requestSeek(contentPositionMs: number): Promise<void> {
        return this.post('SyncPlay/Seek', { PositionTicks: msToTicks(Math.max(0, contentPositionMs)) });
    }

    requestNext(): Promise<void> {
        return this.post('SyncPlay/NextItem', { PlaylistItemId: this.currentItemId });
    }

    requestPrevious(): Promise<void> {
        return this.post('SyncPlay/PreviousItem', { PlaylistItemId: this.currentItemId });
    }

    setManualOffsetMs(offsetMs: number): Promise<void> {
        return this.post(MANUAL_OFFSET_PATH, { OffsetTicks: msToTicks(offsetMs) });
    }

    /** GET SyncPlay/Hybrid/State; returns false when not in a group. */
    async refreshState(): Promise<boolean> {
        try {
            const state = await this.ctx.transport.get<HybridGroupState>(STATE_PATH);
            if (!state || !state.GroupId) return false;
            if (!this.groupIdValue) this.groupIdValue = state.GroupId;
            this.onHybridState(state);
            return true;
        } catch (err) {
            this.ctx.logger.debug('no hybrid state', err);
            return false;
        }
    }

    /** GET SyncPlay/Hybrid/Content. */
    async refreshContent(): Promise<ContentDescriptor[]> {
        try {
            const content = await this.ctx.transport.get<ContentDescriptor[]>(CONTENT_PATH);
            this.contentValue = Array.isArray(content) ? content : [];
            this.emitter.emit('content', this.content);
        } catch (err) {
            this.ctx.logger.debug('content refresh failed', err);
        }
        return this.content;
    }

    private async post(path: string, body?: unknown): Promise<void> {
        await this.ctx.transport.post(path, body);
    }

    // ---------- inbound ----------

    /** Entry point for WebSocket messages (also usable directly by hosts/tests). */
    onMessage(msg: InboundMessage): void {
        try {
            if (msg.MessageType === 'SyncPlayCommand') {
                this.handleCommand(msg.Data);
            } else if (msg.MessageType === 'SyncPlayGroupUpdate') {
                this.handleGroupUpdate(msg.Data);
            }
        } catch (err) {
            this.ctx.logger.error('message handling failed', err);
            this.emitter.emit('error', err instanceof Error ? err : new Error(String(err)));
        }
    }

    private handleCommand(cmd: SendCommand): void {
        if (!cmd) return;
        if (!this.timeSync.isReady) {
            this.queuedCommand = cmd;
            return;
        }
        const parsed = parseCommand(cmd);
        if (this.joinedAtMs !== null && parsed.emittedAtMs < this.joinedAtMs) {
            this.ctx.logger.debug('ignoring old command', cmd);
            return;
        }
        this.lastGroupCommand = parsed.command === 'Sync' ? { ...parsed, command: 'Unpause' } : parsed;
        if (this.loading) return; // applied once the media is loaded
        if (!sameId(parsed.playlistItemId, this.currentItemId) && parsed.command !== 'Stop') {
            this.ctx.logger.debug('command for another playlist item', cmd);
            return;
        }
        // Normalise the id format to the one used locally.
        void this.playback.applyCommand({ ...parsed, playlistItemId: this.currentItemId || parsed.playlistItemId });
    }

    private handleGroupUpdate(update: GroupUpdate): void {
        if (!update) return;
        switch (update.Type) {
            case 'GroupJoined': {
                const info = update.Data as GroupInfoDto;
                this.groupIdValue = (info && info.GroupId) || update.GroupId;
                const joinedAt = parseDateMs(info ? info.LastUpdatedAt : null);
                this.joinedAtMs = isFinite(joinedAt) ? joinedAt : null;
                this.timeSync.forceUpdate();
                void this.refreshState();
                void this.refreshContent();
                break;
            }
            case 'GroupLeft':
            case 'NotInGroup':
                this.onLeft();
                break;
            case 'PlayQueue':
                this.onPlayQueue(update.Data as PlayQueueUpdate);
                break;
            case 'StateUpdate': {
                const data = update.Data as GroupStateUpdate;
                if (data && data.State) {
                    this.groupState = data.State;
                    if (this.stateValue) this.stateValue = { ...this.stateValue, State: data.State };
                    this.leaderRole.update();
                }
                break;
            }
            case 'LeaderChanged':
                this.onLeader(update.Data as LeaderInfo, true);
                break;
            case 'SourceStatus':
                this.onSourceStatus(update.Data as MemberSourceStatus);
                break;
            case 'HybridState':
                this.onHybridState(update.Data as HybridGroupState);
                break;
            default:
                break;
        }
        this.emitter.emit('groupUpdate', update);
    }

    private onLeft(): void {
        this.groupIdValue = null;
        this.joinedAtMs = null;
        this.stateValue = null;
        this.leaderValue = null;
        this.groupState = null;
        this.queueValue = null;
        this.queueLastUpdateMs = 0;
        this.lastGroupCommand = null;
        this.loadGeneration++;
        this.loading = false;
        this.playback.reset();
        this.reporter.reset();
        this.leaderRole.update();
        this.alignment.stop();
        this.clearEndedTimer();
        if (this.wasLeader) {
            this.wasLeader = false;
            this.playback.setLeader(false);
        }
        if (this.currentItemId) {
            this.currentItemId = null;
            this.mapper.reset();
            void this.options.mediaLoader.unload().catch((err: unknown) => this.ctx.logger.warn('unload failed', err));
        }
    }

    private onHybridState(state: HybridGroupState): void {
        if (!state) return;
        this.stateValue = state;
        if (state.State) this.groupState = state.State;
        const own = this.ownMember(state);
        if (own) {
            this.toleranceMs = own.ToleranceMs || 0;
            if (own.Source) this.applyOwnSource(own.Source, false);
        }
        if (state.Leader) this.onLeader(state.Leader, false);
        this.leaderRole.update();
        this.emitter.emit('state', state);
    }

    private ownMember(state: HybridGroupState) {
        const own = this.ctx.transport.getSessionId();
        if (!own || !state.Members) return null;
        return state.Members.filter(m => sameId(m.SessionId, own))[0] || null;
    }

    private onLeader(info: LeaderInfo, explicit: boolean): void {
        if (!info) return;
        const prev = this.leaderValue;
        const changed = !prev || prev.Epoch !== info.Epoch || !sameId(prev.SessionId, info.SessionId);
        this.leaderValue = info;
        const isLeader = this.isLeader;
        if (isLeader !== this.wasLeader) {
            this.wasLeader = isLeader;
            this.playback.setLeader(isLeader);
        }
        this.leaderRole.update();
        if (explicit || changed) this.emitter.emit('leader', info);
    }

    private onSourceStatus(status: MemberSourceStatus): void {
        if (!status) return;
        const own = this.ctx.transport.getSessionId();
        if (own && status.SessionId && !sameId(status.SessionId, own)) return;
        this.applyOwnSource(status, true);
    }

    private applyOwnSource(status: MemberSourceStatus, explicit: boolean): void {
        if (!sameId(status.PlaylistItemId, this.currentItemId)) return;
        const prev = this.mapper.status;
        const changedMapping = this.mapper.update(status);
        const changed = changedMapping || !prev || prev.Status !== status.Status;
        if (changedMapping) this.onMappingChanged();
        this.alignment.update();
        if (explicit || changed) this.emitter.emit('source', status);
    }

    private onMappingChanged(): void {
        this.playback.onMappingChanged();
        // While paused at a known content position, move the local player to the new mapping.
        const cmd = this.playback.lastCommand;
        const player = this.ctx.player;
        if (!this.loading && cmd && cmd.command === 'Pause' && cmd.positionMs !== null && !player.isPlaying()) {
            player.seek(Math.max(0, this.mapper.toLocal(cmd.positionMs))).catch((err: unknown) => {
                this.ctx.logger.warn('re-seek after mapping change failed', err);
            });
        }
    }

    private onPlayQueue(queue: PlayQueueUpdate): void {
        if (!queue) return;
        const ts = parseDateMs(queue.LastUpdate);
        if (this.queueValue && ts <= this.queueLastUpdateMs) {
            this.ctx.logger.debug('ignoring old play queue', queue);
            return;
        }
        this.queueValue = queue;
        this.queueLastUpdateMs = isFinite(ts) ? ts : 0;
        this.emitter.emit('queue', queue);

        const playing = queue.PlayingItemIndex >= 0 && queue.Playlist ? queue.Playlist[queue.PlayingItemIndex] : undefined;
        if (!playing) {
            void this.refreshContent();
            if (this.currentItemId) this.unloadCurrent();
            return;
        }
        const reload = RELOAD_REASONS.indexOf(queue.Reason) !== -1;
        if (reload || !sameId(playing.PlaylistItemId, this.currentItemId)) {
            void this.loadItem(playing, this.estimateStartMs(queue, playing.PlaylistItemId));
        } else {
            void this.refreshContent();
        }
    }

    private estimateStartMs(queue: PlayQueueUpdate, playlistItemId: string): number {
        const cmd = this.lastGroupCommand;
        if (cmd && sameId(cmd.playlistItemId, playlistItemId) && cmd.emittedAtMs >= this.queueLastUpdateMs && cmd.positionMs !== null) {
            return cmd.command === 'Unpause' ? this.playback.estimateCurrent(cmd.positionMs, cmd.whenServerMs) : cmd.positionMs;
        }
        const start = ticksToMs(queue.StartPositionTicks || 0);
        if (queue.IsPlaying && this.queueLastUpdateMs > 0) {
            return this.playback.estimateCurrent(start, this.queueLastUpdateMs);
        }
        return start;
    }

    private unloadCurrent(): void {
        this.loadGeneration++;
        this.loading = false;
        this.currentItemId = null;
        this.declaredKind = null;
        this.mapper.reset();
        this.playback.reset();
        this.reporter.reset();
        this.alignment.update();
        this.leaderRole.update();
        void this.options.mediaLoader.unload().catch((err: unknown) => this.ctx.logger.warn('unload failed', err));
    }

    private onStopCommand(): void {
        this.unloadCurrent();
    }

    private findContent(playlistItemId: string | null): ContentDescriptor | null {
        if (!playlistItemId) return null;
        return this.contentValue.filter(c => sameId(c.PlaylistItemId, playlistItemId))[0] || null;
    }

    /** Source flow: resolveSource → POST Source → mediaLoader.load → pause → apply pending command → Ready. */
    private async loadItem(item: SyncPlayQueueItem, startContentMs: number): Promise<void> {
        const gen = ++this.loadGeneration;
        const playlistItemId = item.PlaylistItemId;
        this.loading = true;
        this.currentItemId = playlistItemId;
        this.declaredKind = null;
        this.clearEndedTimer();
        this.playback.reset();
        this.reporter.reset();
        this.mapper.reset();
        this.playback.onMappingChanged();
        this.alignment.update();
        this.leaderRole.update();

        let loaded: boolean;
        try {
            loaded = await this.prepareMedia(gen, item, startContentMs);
        } catch (err) {
            if (gen === this.loadGeneration) {
                this.loading = false;
                this.ctx.logger.error('loading media failed', err);
                this.emitter.emit('error', err instanceof Error ? err : new Error(String(err)));
            }
            return;
        }
        if (!loaded || gen !== this.loadGeneration) return;

        this.loading = false;
        this.leaderRole.update();
        const cmd = this.lastGroupCommand;
        if (cmd && sameId(cmd.playlistItemId, playlistItemId) && cmd.emittedAtMs >= this.queueLastUpdateMs) {
            await this.playback.applyCommand({ ...cmd, playlistItemId, fromSync: false });
        }
        this.reporter.sendReady();
        this.alignment.update();
    }

    /** Returns false when superseded by a newer load. */
    private async prepareMedia(gen: number, item: SyncPlayQueueItem, startContentMs: number): Promise<boolean> {
        const { transport, player } = this.ctx;
        const playlistItemId = item.PlaylistItemId;
        await this.refreshContent();
        if (gen !== this.loadGeneration) return false;
        const content: ContentDescriptor = this.findContent(playlistItemId) || {
            PlaylistItemId: playlistItemId, ItemId: item.ItemId, Name: '', RunTimeTicks: 0, IsPlaying: true
        };

        const decl = await this.options.resolveSource(content);
        if (gen !== this.loadGeneration) return false;
        const declaration: SourceDeclaration = { ...decl, PlaylistItemId: playlistItemId };
        this.declaredKind = declaration.Kind;
        try {
            await transport.post(SOURCE_PATH, declaration);
        } catch (err) {
            this.ctx.logger.warn('source declaration failed', err);
        }
        if (gen !== this.loadGeneration) return false;

        const req: MediaSourceRequest = declaration.Kind === 'Local' ?
            { kind: 'Local', playlistItemId } :
            { kind: declaration.Kind, playlistItemId, itemId: content.ItemId || item.ItemId };
        await this.options.mediaLoader.load(req, Math.max(0, this.mapper.toLocal(startContentMs)));
        if (gen !== this.loadGeneration) return false;
        try {
            await player.pause();
        } catch (err) {
            this.ctx.logger.debug('pause after load failed', err);
        }
        return gen === this.loadGeneration;
    }

    private onEnded(): void {
        const itemId = this.currentItemId;
        if (!itemId || !this.isJoined) return;
        const next = () => {
            this.requestNext().catch((err: unknown) => this.ctx.logger.debug('next item failed', err));
        };
        if (this.isLeader) {
            next();
            return;
        }
        this.clearEndedTimer();
        this.endedTimer = this.ctx.scheduler.setTimeout(() => {
            this.endedTimer = null;
            if (this.currentItemId === itemId) next();
        }, FOLLOWER_ENDED_GRACE_MS);
    }

    private clearEndedTimer(): void {
        if (this.endedTimer !== null) {
            this.ctx.scheduler.clearTimeout(this.endedTimer);
            this.endedTimer = null;
        }
    }
}
