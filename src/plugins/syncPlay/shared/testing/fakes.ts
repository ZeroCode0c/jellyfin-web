/**
 * Deterministic fakes for tests (also usable by the web-ui and mpv test suites).
 */
import type {
    Clock, InboundMessage, MediaLoader, MediaSourceRequest, PlayerEvent, Scheduler, SyncPlayer, TimeSample, Transport
} from '../contracts';

interface Timer { id: number; due: number; cb: () => void }

/** Fake clock + scheduler. Time only moves with `advance`. */
export class FakeTimers implements Clock, Scheduler {
    private current: number;
    private timers: Timer[] = [];
    private nextId = 1;

    constructor(start = 1_700_000_000_000) {
        this.current = start;
    }

    now(): number {
        return this.current;
    }

    setTimeout(cb: () => void, ms: number): unknown {
        const timer = { id: this.nextId++, due: this.current + Math.max(0, ms || 0), cb };
        this.timers.push(timer);
        return timer.id;
    }

    clearTimeout(handle: unknown): void {
        this.timers = this.timers.filter(t => t.id !== handle);
    }

    get pending(): number {
        return this.timers.length;
    }

    /** Runs timers due within `ms`, in order, flushing microtasks after each. */
    async advance(ms: number): Promise<void> {
        const target = this.current + ms;
        await flushMicrotasks();
        for (;;) {
            const next = this.nextDue(target);
            if (!next) break;
            this.timers = this.timers.filter(t => t !== next);
            this.current = Math.max(this.current, next.due);
            next.cb();
            await flushMicrotasks();
        }
        this.current = target;
        await flushMicrotasks();
    }

    private nextDue(target: number): Timer | null {
        let best: Timer | null = null;
        for (const t of this.timers) {
            if (t.due <= target && (!best || t.due < best.due || (t.due === best.due && t.id < best.id))) best = t;
        }
        return best;
    }
}

export async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

export interface RecordedRequest { method: 'GET' | 'POST'; path: string; body?: unknown }

/** Records requests; GET responses and time samples are configurable. */
export class FakeTransport implements Transport {
    requests: RecordedRequest[] = [];
    getResponses: Record<string, unknown> = {};
    sessionId: string | null = 'self';
    /** server - local offset used to synthesise time samples. */
    serverOffsetMs = 0;
    /** One-way network delay for time samples. */
    oneWayDelayMs = 10;
    private listeners: Array<(msg: InboundMessage) => void> = [];

    constructor(private readonly clock: Clock) {}

    post<T = unknown>(path: string, body?: unknown): Promise<T> {
        this.requests.push({ method: 'POST', path, body });
        return Promise.resolve(undefined as unknown as T);
    }

    get<T = unknown>(path: string): Promise<T> {
        this.requests.push({ method: 'GET', path });
        if (Object.prototype.hasOwnProperty.call(this.getResponses, path)) {
            const value = this.getResponses[path];
            if (value instanceof Error) return Promise.reject(value);
            return Promise.resolve(value as T);
        }
        return Promise.reject(new Error(`404 ${path}`));
    }

    timeSample(): Promise<TimeSample> {
        const t0 = this.clock.now();
        return Promise.resolve({
            requestSent: new Date(t0),
            requestReceived: new Date(t0 + this.oneWayDelayMs + this.serverOffsetMs),
            responseSent: new Date(t0 + this.oneWayDelayMs + this.serverOffsetMs),
            responseReceived: new Date(t0 + 2 * this.oneWayDelayMs)
        });
    }

    onMessage(cb: (msg: InboundMessage) => void): () => void {
        this.listeners.push(cb);
        return () => {
            this.listeners = this.listeners.filter(l => l !== cb);
        };
    }

    getSessionId(): string | null {
        return this.sessionId;
    }

    emit(msg: InboundMessage): void {
        for (const l of this.listeners.slice(0)) l(msg);
    }

    posts(path?: string): RecordedRequest[] {
        return this.requests.filter(r => r.method === 'POST' && (!path || r.path === path));
    }

    clear(): void {
        this.requests = [];
    }
}

/** A player whose position advances with the fake clock at `rate`. */
export class FakePlayer implements SyncPlayer {
    capabilities = { playbackRate: true, preciseSeek: true };
    calls: string[] = [];
    rate = 1;
    buffering = false;
    durationMs: number | null = 3_600_000;
    private playing = false;
    private basePosition = 0;
    private baseTime: number;
    private handlers: { [K in PlayerEvent]?: Array<() => void> } = {};

    constructor(private readonly clock: Clock) {
        this.baseTime = clock.now();
    }

    getPositionMs(): number {
        if (!this.playing || this.buffering) return this.basePosition;
        return this.basePosition + (this.clock.now() - this.baseTime) * this.rate;
    }

    getDurationMs(): number | null {
        return this.durationMs;
    }

    isPlaying(): boolean {
        return this.playing;
    }

    isBuffering(): boolean {
        return this.buffering;
    }

    play(): Promise<void> {
        this.calls.push('play');
        if (!this.playing) {
            this.rebase();
            this.playing = true;
            this.fire('playing');
        }
        return Promise.resolve();
    }

    pause(): Promise<void> {
        this.calls.push('pause');
        if (this.playing) {
            this.rebase();
            this.playing = false;
            this.fire('pause');
        }
        return Promise.resolve();
    }

    seek(positionMs: number): Promise<void> {
        this.calls.push(`seek:${Math.round(positionMs)}`);
        this.basePosition = positionMs;
        this.baseTime = this.clock.now();
        this.fire('seeked');
        return Promise.resolve();
    }

    setPlaybackRate(rate: number): void {
        this.rebase();
        this.calls.push(`rate:${rate.toFixed(3)}`);
        this.rate = rate;
    }

    on(event: PlayerEvent, cb: () => void): () => void {
        const list = this.handlers[event] || [];
        list.push(cb);
        this.handlers[event] = list;
        return () => {
            this.handlers[event] = (this.handlers[event] || []).filter(h => h !== cb);
        };
    }

    fire(event: PlayerEvent): void {
        for (const h of (this.handlers[event] || []).slice(0)) h();
    }

    /** Simulates a stall: position freezes and `waiting` fires. */
    startBuffering(): void {
        this.rebase();
        this.buffering = true;
        this.fire('waiting');
    }

    stopBuffering(): void {
        this.baseTime = this.clock.now();
        this.buffering = false;
        if (this.playing) this.fire('playing');
    }

    /** Sets the position without events (e.g. after load). */
    setPosition(ms: number): void {
        this.basePosition = ms;
        this.baseTime = this.clock.now();
    }

    private rebase(): void {
        this.basePosition = this.getPositionMs();
        this.baseTime = this.clock.now();
    }
}

export class FakeMediaLoader implements MediaLoader {
    loads: Array<{ req: MediaSourceRequest; startPositionMs: number }> = [];
    unloads = 0;

    constructor(private readonly player?: FakePlayer) {}

    load(req: MediaSourceRequest, startPositionMs: number): Promise<void> {
        this.loads.push({ req, startPositionMs });
        if (this.player) this.player.setPosition(startPositionMs);
        return Promise.resolve();
    }

    unload(): Promise<void> {
        this.unloads++;
        return Promise.resolve();
    }
}
