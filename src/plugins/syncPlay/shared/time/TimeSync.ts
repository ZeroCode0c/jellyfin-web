/**
 * Time synchronisation with the server (port of core/timeSync/TimeSync.js) plus jitter estimation.
 *
 * offset = server - local (ms). The measurement with the minimum round-trip delay among the
 * last 8 is used; jitter is the population standard deviation of the tracked round-trip delays.
 */
import type { Clock, Logger, Scheduler, TimeSample, Transport } from '../contracts';
import { Emitter } from '../util/Emitter';

export const TIME_SYNC_TRACKED_MEASUREMENTS = 8;
export const TIME_SYNC_GREEDY_INTERVAL_MS = 1000;
export const TIME_SYNC_LOW_PROFILE_INTERVAL_MS = 60000;
export const TIME_SYNC_GREEDY_PING_COUNT = 3;

export class Measurement {
    readonly requestSent: number;
    readonly requestReceived: number;
    readonly responseSent: number;
    readonly responseReceived: number;

    constructor(sample: TimeSample) {
        this.requestSent = sample.requestSent.getTime();
        this.requestReceived = sample.requestReceived.getTime();
        this.responseSent = sample.responseSent.getTime();
        this.responseReceived = sample.responseReceived.getTime();
    }

    /** Time offset from the server (server - local), in ms. */
    get offsetMs(): number {
        return ((this.requestReceived - this.requestSent) + (this.responseSent - this.responseReceived)) / 2;
    }

    /** Round-trip delay excluding server processing time, in ms. */
    get delayMs(): number {
        return (this.responseReceived - this.requestSent) - (this.responseSent - this.requestReceived);
    }

    /** Classic "ping" (half the round trip), in ms. */
    get pingMs(): number {
        return Math.round(this.delayMs / 2);
    }
}

export interface TimeSyncUpdate {
    offsetMs: number;
    rttMs: number;
    jitterMs: number;
    pingMs: number;
}

export interface TimeSyncEvents {
    update: TimeSyncUpdate;
    error: Error;
}

/** The subset of TimeSync used by the other components (easy to fake). */
export interface TimeReference {
    readonly isReady: boolean;
    localToServer(localMs: number): number;
    serverToLocal(serverMs: number): number;
}

export class TimeSync implements TimeReference {
    private readonly emitter = new Emitter<TimeSyncEvents>();
    private measurements: Measurement[] = [];
    private best: Measurement | null = null;
    private poller: unknown = null;
    private stopped = true;
    private pings = 0;
    private interval = TIME_SYNC_GREEDY_INTERVAL_MS;
    private inFlight = false;

    constructor(
        private readonly transport: Pick<Transport, 'timeSample'>,
        private readonly scheduler: Scheduler,
        private readonly logger: Logger,
        private readonly clock?: Clock
    ) {}

    get isReady(): boolean {
        return this.best !== null;
    }

    get offsetMs(): number {
        return this.best ? this.best.offsetMs : 0;
    }

    get rttMs(): number {
        return this.best ? this.best.delayMs : 0;
    }

    get pingMs(): number {
        return this.best ? this.best.pingMs : 0;
    }

    get jitterMs(): number {
        const n = this.measurements.length;
        if (n < 2) return 0;
        let sum = 0;
        for (const m of this.measurements) sum += m.delayMs;
        const mean = sum / n;
        let sq = 0;
        for (const m of this.measurements) sq += (m.delayMs - mean) * (m.delayMs - mean);
        return Math.sqrt(sq / n);
    }

    /** Current server time estimate, in epoch ms (requires a clock). */
    serverNow(): number {
        const now = this.clock ? this.clock.now() : Date.now();
        return this.localToServer(now);
    }

    localToServer(localMs: number): number {
        return localMs + this.offsetMs;
    }

    serverToLocal(serverMs: number): number {
        return serverMs - this.offsetMs;
    }

    on<K extends keyof TimeSyncEvents>(event: K, cb: (p: TimeSyncEvents[K]) => void): () => void {
        return this.emitter.on(event, cb);
    }

    /** Adds a measurement (also used directly by tests). */
    addSample(sample: TimeSample): void {
        const m = new Measurement(sample);
        this.measurements.push(m);
        if (this.measurements.length > TIME_SYNC_TRACKED_MEASUREMENTS) {
            this.measurements.shift();
        }
        const sorted = this.measurements.slice(0);
        sorted.sort((a, b) => a.delayMs - b.delayMs);
        this.best = sorted[0];

        if (this.pings >= TIME_SYNC_GREEDY_PING_COUNT) {
            this.interval = TIME_SYNC_LOW_PROFILE_INTERVAL_MS;
        } else {
            this.pings++;
        }

        this.emitter.emit('update', {
            offsetMs: this.offsetMs,
            rttMs: this.rttMs,
            jitterMs: this.jitterMs,
            pingMs: this.pingMs
        });
    }

    /** Starts polling. The first request is sent immediately. */
    start(): void {
        if (!this.stopped) return;
        this.stopped = false;
        this.arm(0);
    }

    stop(): void {
        this.stopped = true;
        if (this.poller !== null) {
            this.scheduler.clearTimeout(this.poller);
            this.poller = null;
        }
    }

    /** Back to greedy mode (1 s x3 then 60 s). */
    forceUpdate(): void {
        this.stop();
        this.interval = TIME_SYNC_GREEDY_INTERVAL_MS;
        this.pings = 0;
        this.start();
    }

    reset(): void {
        this.measurements = [];
        this.best = null;
    }

    private arm(ms: number): void {
        if (this.stopped || this.poller !== null) return;
        this.poller = this.scheduler.setTimeout(() => {
            this.poller = null;
            void this.poll();
        }, ms);
    }

    private async poll(): Promise<void> {
        if (this.stopped || this.inFlight) return;
        this.inFlight = true;
        try {
            const sample = await this.transport.timeSample();
            if (!this.stopped) this.addSample(sample);
        } catch (err) {
            this.logger.debug('time sync request failed', err);
            this.emitter.emit('error', err instanceof Error ? err : new Error(String(err)));
        } finally {
            this.inFlight = false;
        }
        this.arm(this.interval);
    }
}
