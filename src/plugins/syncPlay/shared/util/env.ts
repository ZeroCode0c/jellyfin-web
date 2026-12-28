import { TICKS_PER_MS, type Clock, type Logger, type Scheduler, type SyncSettings } from '../contracts';

export const DEFAULT_SETTINGS: SyncSettings = {
    minDelaySpeedToSyncMs: 60,
    maxDelaySpeedToSyncMs: 3000,
    speedToSyncDurationMs: 1000,
    minDelaySkipToSyncMs: 400,
    useSpeedToSync: true,
    useSkipToSync: true,
    heartbeatIntervalMs: 1000,
    metricsIntervalMs: 5000,
    alignmentSampleSeconds: 30,
    bufferingThresholdMs: 1000
};

export function resolveSettings(partial?: Partial<SyncSettings>): SyncSettings {
    const out: SyncSettings = { ...DEFAULT_SETTINGS };
    if (partial) {
        for (const key of Object.keys(partial) as Array<keyof SyncSettings>) {
            const value = partial[key];
            if (value !== undefined) {
                (out as unknown as Record<string, unknown>)[key] = value;
            }
        }
    }
    return out;
}

export const systemClock: Clock = {
    now: () => Date.now()
};

export const systemScheduler: Scheduler = {
    setTimeout: (cb: () => void, ms: number) => setTimeout(cb, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

const PREFIX = '[HybridSyncPlay]';

export const consoleLogger: Logger = {
    debug: (...a: unknown[]) => console.debug(PREFIX, ...a),
    info: (...a: unknown[]) => console.info(PREFIX, ...a),
    warn: (...a: unknown[]) => console.warn(PREFIX, ...a),
    error: (...a: unknown[]) => console.error(PREFIX, ...a)
};

export const silentLogger: Logger = {
    debug: () => { /* silent */ },
    info: () => { /* silent */ },
    warn: () => { /* silent */ },
    error: () => { /* silent */ }
};

export function ticksToMs(ticks: number): number {
    return ticks / TICKS_PER_MS;
}

export function msToTicks(ms: number): number {
    return Math.round(ms * TICKS_PER_MS);
}

/** ISO-8601 UTC string for an epoch-ms value. */
export function toIso(ms: number): string {
    return new Date(ms).toISOString();
}

/** Parses an ISO date (or epoch ms) into epoch ms; NaN when invalid. */
export function parseDateMs(value: string | number | Date | null | undefined): number {
    if (value === null || value === undefined) return NaN;
    if (typeof value === 'number') return value;
    if (value instanceof Date) return value.getTime();
    return new Date(value).getTime();
}

/** Repeating timer on top of an injectable Scheduler. */
export class Interval {
    private handle: unknown = null;
    private running = false;

    constructor(
        private readonly scheduler: Scheduler,
        private readonly ms: () => number,
        private readonly cb: () => void
    ) {}

    get isRunning(): boolean {
        return this.running;
    }

    start(immediate = false): void {
        if (this.running) return;
        this.running = true;
        if (immediate) this.cb();
        this.arm();
    }

    stop(): void {
        this.running = false;
        if (this.handle !== null) {
            this.scheduler.clearTimeout(this.handle);
            this.handle = null;
        }
    }

    private arm(): void {
        if (!this.running) return;
        this.handle = this.scheduler.setTimeout(() => {
            this.handle = null;
            if (!this.running) return;
            this.cb();
            this.arm();
        }, this.ms());
    }
}
