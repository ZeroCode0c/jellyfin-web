/**
 * Hybrid SyncPlay — shared client contracts.
 *
 * RULES for everything under src/plugins/syncPlay/shared/:
 *  - pure TypeScript, no DOM types, no `window`, no jellyfin-web imports, no webpack aliases;
 *  - only relative imports inside shared/;
 *  - must bundle with esbuild for Node 24 (the syncplay-mpv client imports it).
 *
 * Wire format: JSON with PascalCase keys, enums as strings, dates as ISO-8601 UTC strings,
 * time positions in ticks (1 tick = 100 ns, 10_000 ticks = 1 ms).
 * See HYBRID_SYNCPLAY_SPEC.md at the repository root.
 */

export const TICKS_PER_MS = 10_000;

// ---------- enums (string values on the wire) ----------
export type GroupMode = 'Classic' | 'Hybrid';
export type MediaSourceKind = 'Stream' | 'Transcode' | 'Local';
export type SyncClientKind = 'Browser' | 'Mpv' | 'Other';
export type SourceMatchStatus = 'Pending' | 'ExactMatch' | 'NeedsAlignment' | 'Aligned' | 'Incompatible';
export type GroupStateType = 'Idle' | 'Waiting' | 'Paused' | 'Playing';
export type SendCommandType = 'Unpause' | 'Pause' | 'Stop' | 'Seek' | 'Sync';
export type GroupUpdateType =
    | 'UserJoined' | 'UserLeft' | 'GroupJoined' | 'GroupLeft' | 'StateUpdate' | 'PlayQueue'
    | 'NotInGroup' | 'GroupDoesNotExist' | 'LibraryAccessDenied'
    | 'LeaderChanged' | 'SourceStatus' | 'HybridState';

// ---------- DTOs (mirror MediaBrowser.Model/SyncPlay[/Hybrid]) ----------
export interface GroupInfoDto {
    GroupId: string; GroupName: string; State: GroupStateType;
    Participants: string[]; LastUpdatedAt: string; Mode: GroupMode;
}

export interface SendCommand {
    GroupId: string; PlaylistItemId: string; When: string;
    PositionTicks: number | null; Command: SendCommandType; EmittedAt: string;
}

export interface SyncPlayQueueItem { ItemId: string; PlaylistItemId: string }

export interface PlayQueueUpdate {
    Reason: string; LastUpdate: string; Playlist: SyncPlayQueueItem[];
    PlayingItemIndex: number; StartPositionTicks: number; IsPlaying: boolean;
    ShuffleMode: string; RepeatMode: string;
}

/** Data of a `StateUpdate` group update. */
export interface GroupStateUpdate { State: GroupStateType; Reason: string }

export interface GroupUpdate<T = unknown> { GroupId: string; Type: GroupUpdateType; Data: T }

export interface MemberMetrics {
    RttMs: number; JitterMs: number; BufferingEvents: number;
    SupportsPlaybackRate: boolean; PreciseSeek: boolean; ClientKind: SyncClientKind;
    OnBattery?: boolean | null; PlaybackDiffMs?: number | null;
}

export interface SourceDeclaration {
    PlaylistItemId: string; Kind: MediaSourceKind;
    QuickHash?: string | null; FileSizeBytes?: number | null; DurationTicks?: number | null; FileName?: string | null;
}

export interface LeaderHeartbeat {
    Epoch: number; PlaylistItemId: string; PositionTicks: number; When: string;
    IsPlaying: boolean; PlaybackRate: number;
}

export interface AlignmentSample {
    PlaylistItemId: string; Algorithm: 'SPFP1'; FrameRate: 40; LocalStartTicks: number; Features: number[];
}

/** contentTicks = localTicks * Scale + OffsetTicks */
export interface MemberSourceStatus {
    SessionId: string; PlaylistItemId: string; Kind: MediaSourceKind; Status: SourceMatchStatus;
    OffsetTicks: number; Scale: number; Confidence?: number | null;
}

export interface LeaderInfo { SessionId: string; UserName: string; Epoch: number; Score: number; Reason: string }

export interface HybridMemberInfo {
    SessionId: string; UserName: string; IsGuest: boolean; IsLeader: boolean; Score: number;
    IsBuffering: boolean; Metrics?: MemberMetrics | null; Source?: MemberSourceStatus | null; ToleranceMs: number;
}

export interface HybridGroupState {
    GroupId: string; Mode: GroupMode; State: GroupStateType; Leader: LeaderInfo; Members: HybridMemberInfo[];
}

export interface ContentDescriptor {
    PlaylistItemId: string; ItemId: string; Name: string; ProductionYear?: number | null; RunTimeTicks: number;
    QuickHash?: string | null; FileSizeBytes?: number | null; Container?: string | null;
    VideoCodec?: string | null; AudioCodec?: string | null; IsPlaying: boolean;
}

export interface InviteCreateRequest { GroupId: string; ExpiresInMinutes?: number; MaxUses?: number }
export interface InviteRedeemRequest { Token: string; DisplayName: string }
export interface InviteInfo { Token: string; GroupId: string; ExpiresAt: string; MaxUses: number; Uses: number; JoinPath: string }
export interface InviteRedeemResult { AccessToken: string; UserId: string; UserName: string; ServerId: string; GroupId: string; ExpiresAt: string }

/** POST SyncPlay/Hybrid/Identify: a local file to find in the library. */
export interface IdentifyRequest { QuickHash?: string | null; FileSizeBytes?: number | null; FileName?: string | null; DurationTicks?: number | null }
/** Hash: the library holds this very file. Name: the file name names it and the duration agrees. */
export type IdentifyMatchKind = 'Hash' | 'Name';
export interface IdentifyCandidate {
    ItemId: string; Name: string; SeriesName?: string | null; ParentIndexNumber?: number | null; IndexNumber?: number | null;
    ProductionYear?: number | null; RunTimeTicks?: number | null; Match: IdentifyMatchKind;
}

// ---------- WebSocket ----------
/** Messages relevant to SyncPlay arriving on /socket. */
export type InboundMessage =
    | { MessageType: 'SyncPlayCommand'; Data: SendCommand }
    | { MessageType: 'SyncPlayGroupUpdate'; Data: GroupUpdate };

// ---------- environment abstractions ----------

/** Raw NTP-like exchange against GET /GetUtcTime. All dates are local-clock except the two server ones. */
export interface TimeSample {
    requestSent: Date; requestReceived: Date; responseSent: Date; responseReceived: Date;
}

/** Network access, implemented per environment (web: apiClient; mpv: fetch + WebSocket). */
export interface Transport {
    /** POST to a path relative to the server base URL, e.g. "SyncPlay/Hybrid/Heartbeat". Resolves with parsed JSON or undefined (204). */
    post<T = unknown>(path: string, body?: unknown): Promise<T>;
    get<T = unknown>(path: string): Promise<T>;
    /** Performs one GET /GetUtcTime exchange. */
    timeSample(): Promise<TimeSample>;
    /** Subscribes to SyncPlay WebSocket messages. Returns an unsubscribe function. */
    onMessage(cb: (msg: InboundMessage) => void): () => void;
    /** Own session id (server SessionInfo.Id), known after the WebSocket is open. */
    getSessionId(): string | null;
}

export type PlayerEvent = 'timeupdate' | 'playing' | 'pause' | 'waiting' | 'seeked' | 'ended' | 'error';

/**
 * A media player, positions in milliseconds of the LOCAL FILE (not content time).
 * The core converts content <-> local with SourceMapper.
 */
export interface SyncPlayer {
    readonly capabilities: { playbackRate: boolean; preciseSeek: boolean };
    getPositionMs(): number;
    getDurationMs(): number | null;
    isPlaying(): boolean;
    isBuffering(): boolean;
    play(): Promise<void>;
    pause(): Promise<void>;
    seek(positionMs: number): Promise<void>;
    setPlaybackRate(rate: number): void;
    on(event: PlayerEvent, cb: () => void): () => void;
}

/** Media to load for a playlist item. */
export type MediaSourceRequest =
    | { kind: 'Local'; playlistItemId: string }
    | { kind: 'Stream' | 'Transcode'; playlistItemId: string; itemId: string };

/** Environment hook: the core asks the host app to (re)load media when the playing item changes. */
export interface MediaLoader {
    load(req: MediaSourceRequest, startPositionMs: number): Promise<void>;
    unload(): Promise<void>;
}

export interface Clock { now(): number }
export interface Scheduler {
    setTimeout(cb: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
}
export interface Logger { debug(...a: unknown[]): void; info(...a: unknown[]): void; warn(...a: unknown[]): void; error(...a: unknown[]): void }

/** Tunables. Defaults match the classic web client where applicable. */
export interface SyncSettings {
    minDelaySpeedToSyncMs: number; // 60
    maxDelaySpeedToSyncMs: number; // 3000
    speedToSyncDurationMs: number; // 1000
    minDelaySkipToSyncMs: number; // 400
    useSpeedToSync: boolean; // true
    useSkipToSync: boolean; // true
    heartbeatIntervalMs: number; // 1000
    metricsIntervalMs: number; // 5000
    alignmentSampleSeconds: number; // 30
    /** Time the player must stay in `waiting` before Buffering is reported (classic uses 3000). */
    bufferingThresholdMs: number; // 1000
}

// ---------- the core API (implemented in shared/HybridSyncSession.ts) ----------

export interface HybridSessionEvents {
    state: HybridGroupState;
    leader: LeaderInfo;
    source: MemberSourceStatus;
    queue: PlayQueueUpdate;
    content: ContentDescriptor[];
    /** Signed difference reference - local, in ms of content time. */
    diff: number;
    /** Human readable sync action, e.g. "SpeedToSync x1.05" or "SkipToSync". */
    syncAction: string;
    groupUpdate: GroupUpdate;
    error: Error;
}

export interface HybridSessionOptions {
    transport: Transport;
    player: SyncPlayer;
    mediaLoader: MediaLoader;
    clientKind: SyncClientKind;
    /** Called when the current item needs a source; returns the declaration (local file hash etc.). */
    resolveSource(content: ContentDescriptor): Promise<SourceDeclaration>;
    /** Optional: provides SPFP1 features for [localStartMs, localStartMs + seconds) of the local file. */
    captureAlignment?(localStartMs: number, seconds: number): Promise<number[] | null>;
    settings?: Partial<SyncSettings>;
    clock?: Clock;
    scheduler?: Scheduler;
    logger?: Logger;
    onBattery?(): boolean | null;
}

export interface HybridSyncSessionApi {
    start(): Promise<void>;
    stop(): Promise<void>;
    readonly isLeader: boolean;
    readonly state: HybridGroupState | null;
    requestPause(): Promise<void>;
    requestUnpause(): Promise<void>;
    requestSeek(contentPositionMs: number): Promise<void>;
    requestNext(): Promise<void>;
    requestPrevious(): Promise<void>;
    setManualOffsetMs(offsetMs: number): Promise<void>;
    on<K extends keyof HybridSessionEvents>(event: K, cb: (payload: HybridSessionEvents[K]) => void): () => void;
}
