/**
 * Hybrid SyncPlay shared core — public API (DOM-free, bundles for Node 24).
 */
export * from './contracts';

export { HybridSyncSession, sameId, SOURCE_PATH, STATE_PATH, CONTENT_PATH, MANUAL_OFFSET_PATH, FOLLOWER_ENDED_GRACE_MS } from './HybridSyncSession';

export { TimeSync, Measurement, type TimeReference, type TimeSyncUpdate, type TimeSyncEvents } from './time/TimeSync';
export { SourceMapper } from './sync/SourceMapper';
export {
    PlaybackSync, parseCommand, SYNC_ACTION_NONE,
    type PlaybackCommand, type PlaybackSyncDeps, type PlaybackSyncHost
} from './sync/PlaybackSync';
export { LeaderRole, HEARTBEAT_PATH, type LeaderRoleHost } from './sync/LeaderRole';
export {
    PlaybackReporter, MetricsReporter, BUFFERING_PATH, READY_PATH, PING_PATH, METRICS_PATH,
    type PlaybackReport, type ReportingHost, type MetricsHost
} from './sync/Reporting';
export {
    AlignmentController, ALIGNMENT_PATH, ALIGNMENT_MIN_PLAYBACK_MS, ALIGNMENT_RETRY_DELAY_MS, ALIGNMENT_MAX_ATTEMPTS,
    ALIGNMENT_REFRESH_PLAYBACK_MS, ALIGNMENT_FRAME_RATE, normalizeFeatures,
    type CaptureAlignment, type AlignmentHost
} from './sync/AlignmentController';
export type { CoreContext, TimeStats } from './sync/context';

export { FetchTransport, type FetchTransportOptions, type ConnectionStatus } from './transport/FetchTransport';
export {
    redeemInvite, parseInviteUrl, buildInviteUrl, createInvite, listInvites, INVITE_REDEEM_PATH, INVITES_PATH, INVITE_JOIN_ROUTE,
    type InviteDevice, type ParsedInvite
} from './transport/invite';
export {
    buildAuthHeader, HttpError, joinUrl, normalizeBaseUrl, toWebSocketUrl,
    type ClientIdentity, type FetchLike, type FetchResponseLike, type FetchInitLike, type WebSocketLike, type WebSocketCtorLike
} from './transport/http';

export { spqh1, spqh1FromRegions, SPQH1_CHUNK, type ReadRange } from './hash/spqh1';

export { Emitter } from './util/Emitter';
export {
    DEFAULT_SETTINGS, resolveSettings, systemClock, systemScheduler, consoleLogger, silentLogger,
    ticksToMs, msToTicks, toIso, parseDateMs, Interval
} from './util/env';
