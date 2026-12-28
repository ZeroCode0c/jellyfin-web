import type { Clock, Logger, Scheduler, SyncPlayer, SyncSettings, Transport } from '../contracts';
import type { TimeReference } from '../time/TimeSync';
import type { SourceMapper } from './SourceMapper';

/** Time reference with network statistics (implemented by TimeSync). */
export interface TimeStats extends TimeReference {
    readonly rttMs: number;
    readonly jitterMs: number;
}

/** Shared environment handed to every core component. */
export interface CoreContext {
    transport: Transport;
    player: SyncPlayer;
    time: TimeStats;
    mapper: SourceMapper;
    clock: Clock;
    scheduler: Scheduler;
    settings: SyncSettings;
    logger: Logger;
}

export const BUFFERING_WINDOW_MS = 10 * 60 * 1000;
