/**
 * Transport over global fetch + WebSocket (browsers and Node 24).
 *
 * - REST calls carry `Authorization: MediaBrowser Client=…, Device=…, DeviceId=…, Version=…, Token=…`;
 * - WebSocket `<base>/socket?api_key=<token>&deviceId=<id>` with KeepAlive handling
 *   (on `ForceKeepAlive` (Data = seconds) a `KeepAlive` is sent right away and every Data/2 s);
 * - automatic reconnect with exponential backoff (1 s … 30 s);
 * - own session id looked up with `GET Sessions?deviceId=` after every (re)connect.
 */
import type { InboundMessage, Logger, Scheduler, TimeSample, Transport } from '../contracts';
import { consoleLogger, systemScheduler } from '../util/env';
import {
    buildAuthHeader, globalFetch, globalWebSocket, joinUrl, normalizeBaseUrl, requestJson, toWebSocketUrl,
    WS_OPEN, type ClientIdentity, type FetchLike, type WebSocketCtorLike, type WebSocketLike
} from './http';

export interface FetchTransportOptions {
    baseUrl: string;
    accessToken: string;
    deviceId: string;
    deviceName: string;
    client: string;
    version: string;
    /** Overrides for tests / special environments. */
    fetch?: FetchLike;
    WebSocket?: WebSocketCtorLike;
    scheduler?: Scheduler;
    logger?: Logger;
    /**
     * Own user name (e.g. InviteRedeemResult.UserName). Fallback to find the own session id in
     * `HybridState` updates when `GET Sessions` is not allowed (guests).
     */
    userName?: string;
    /** Reconnect backoff bounds (ms). */
    minReconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
}

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'closed';

interface SessionInfoLike { Id?: string; DeviceId?: string }
interface UtcTimeResponse { RequestReceptionTime: string; ResponseTransmissionTime: string }
interface RawMessage { MessageType?: string; MessageId?: string; Data?: unknown }

export class FetchTransport implements Transport {
    readonly baseUrl: string;
    private readonly opts: FetchTransportOptions;
    private readonly fetchImpl: FetchLike;
    private readonly scheduler: Scheduler;
    private readonly logger: Logger;
    private readonly identity: ClientIdentity;
    private listeners: Array<(msg: InboundMessage) => void> = [];
    private statusListeners: Array<(status: ConnectionStatus) => void> = [];
    private rawListeners: Array<(msg: RawMessage) => void> = [];
    private socket: WebSocketLike | null = null;
    private sessionId: string | null = null;
    private statusValue: ConnectionStatus = 'idle';
    private wantOpen = false;
    private reconnectAttempts = 0;
    private reconnectTimer: unknown = null;
    private keepAliveTimer: unknown = null;
    private keepAliveMs = 0;
    private openWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];

    constructor(options: FetchTransportOptions) {
        this.opts = options;
        this.baseUrl = normalizeBaseUrl(options.baseUrl);
        this.fetchImpl = options.fetch || globalFetch();
        this.scheduler = options.scheduler || systemScheduler;
        this.logger = options.logger || consoleLogger;
        this.identity = {
            client: options.client,
            deviceName: options.deviceName,
            deviceId: options.deviceId,
            version: options.version
        };
    }

    get status(): ConnectionStatus {
        return this.statusValue;
    }

    get accessToken(): string {
        return this.opts.accessToken;
    }

    get deviceId(): string {
        return this.opts.deviceId;
    }

    authorizationHeader(): string {
        return buildAuthHeader(this.identity, this.opts.accessToken);
    }

    /** Absolute URL for a server path (e.g. for media streams). */
    url(path: string): string {
        return joinUrl(this.baseUrl, path);
    }

    // ---------- REST ----------

    post<T = unknown>(path: string, body?: unknown): Promise<T> {
        return requestJson<T>(this.fetchImpl, 'POST', this.url(path), this.headers(), body);
    }

    get<T = unknown>(path: string): Promise<T> {
        return requestJson<T>(this.fetchImpl, 'GET', this.url(path), this.headers());
    }

    delete<T = unknown>(path: string): Promise<T> {
        return requestJson<T>(this.fetchImpl, 'DELETE', this.url(path), this.headers());
    }

    async timeSample(): Promise<TimeSample> {
        const requestSent = new Date();
        const data = await this.get<UtcTimeResponse>('GetUtcTime');
        const responseReceived = new Date();
        return {
            requestSent,
            requestReceived: new Date(data.RequestReceptionTime),
            responseSent: new Date(data.ResponseTransmissionTime),
            responseReceived
        };
    }

    /** Optional: POST Sessions/Capabilities/Full so the session is a proper playback client. */
    reportCapabilities(): Promise<void> {
        return this.post<void>('Sessions/Capabilities/Full', {
            PlayableMediaTypes: ['Video', 'Audio'],
            SupportedCommands: [],
            SupportsMediaControl: false,
            SupportsPersistentIdentifier: false
        });
    }

    // ---------- WebSocket ----------

    onMessage(cb: (msg: InboundMessage) => void): () => void {
        this.listeners.push(cb);
        return () => {
            this.listeners = this.listeners.filter(l => l !== cb);
        };
    }

    /** Every parsed WebSocket message (not only SyncPlay). */
    onRawMessage(cb: (msg: { MessageType?: string; MessageId?: string; Data?: unknown }) => void): () => void {
        this.rawListeners.push(cb);
        return () => {
            this.rawListeners = this.rawListeners.filter(l => l !== cb);
        };
    }

    onStatus(cb: (status: ConnectionStatus) => void): () => void {
        this.statusListeners.push(cb);
        return () => {
            this.statusListeners = this.statusListeners.filter(l => l !== cb);
        };
    }

    getSessionId(): string | null {
        return this.sessionId;
    }

    /** Opens the WebSocket; resolves once open and the session id is known (or its lookup failed). */
    connect(): Promise<void> {
        this.wantOpen = true;
        if (this.statusValue === 'open' && this.sessionId) return Promise.resolve();
        const p = new Promise<void>((resolve, reject) => this.openWaiters.push({ resolve, reject }));
        if (!this.socket) this.openSocket();
        return p;
    }

    /** Closes the WebSocket and stops reconnecting. */
    close(): void {
        this.wantOpen = false;
        if (this.reconnectTimer !== null) {
            this.scheduler.clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.stopKeepAlive();
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            detach(socket);
            try {
                socket.close();
            } catch {
                // ignore
            }
        }
        this.setStatus('closed');
        const waiters = this.openWaiters;
        this.openWaiters = [];
        for (const w of waiters) w.reject(new Error('Transport closed'));
    }

    private headers(): Record<string, string> {
        return {
            'Authorization': this.authorizationHeader(),
            'Accept': 'application/json'
        };
    }

    private socketUrl(): string {
        return `${toWebSocketUrl(this.baseUrl)}/socket?api_key=${encodeURIComponent(this.opts.accessToken)}&deviceId=${encodeURIComponent(this.opts.deviceId)}`;
    }

    private openSocket(): void {
        const Ctor = this.opts.WebSocket || globalWebSocket();
        this.setStatus('connecting');
        let socket: WebSocketLike;
        try {
            socket = new Ctor(this.socketUrl());
        } catch (err) {
            this.logger.warn('WebSocket creation failed', err);
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;
        socket.onopen = () => {
            if (this.socket !== socket) return;
            this.reconnectAttempts = 0;
            this.setStatus('open');
            void this.lookupSessionId();
        };
        socket.onmessage = (ev) => {
            if (this.socket !== socket) return;
            this.handleRaw(ev.data);
        };
        socket.onerror = (ev) => {
            this.logger.debug('WebSocket error', ev);
        };
        socket.onclose = () => {
            if (this.socket !== socket) return;
            this.socket = null;
            this.stopKeepAlive();
            this.setStatus('closed');
            if (this.wantOpen) this.scheduleReconnect();
        };
    }

    private scheduleReconnect(): void {
        if (!this.wantOpen || this.reconnectTimer !== null) return;
        const min = this.opts.minReconnectDelayMs ?? 1000;
        const max = this.opts.maxReconnectDelayMs ?? 30000;
        const delay = Math.min(max, min * Math.pow(2, this.reconnectAttempts));
        this.reconnectAttempts++;
        this.logger.info('WebSocket reconnect in', delay, 'ms');
        this.reconnectTimer = this.scheduler.setTimeout(() => {
            this.reconnectTimer = null;
            if (this.wantOpen && !this.socket) this.openSocket();
        }, delay);
    }

    private async lookupSessionId(): Promise<void> {
        try {
            const sessions = await this.get<SessionInfoLike[]>(`Sessions?deviceId=${encodeURIComponent(this.opts.deviceId)}`);
            const list = Array.isArray(sessions) ? sessions : [];
            const own = list.filter(s => s.DeviceId === this.opts.deviceId)[0] || list[0];
            if (own && own.Id) this.sessionId = own.Id;
        } catch (err) {
            this.logger.warn('session id lookup failed', err);
        }
        const waiters = this.openWaiters;
        this.openWaiters = [];
        for (const w of waiters) w.resolve();
    }

    private handleRaw(data: unknown): void {
        let msg: RawMessage;
        try {
            msg = JSON.parse(typeof data === 'string' ? data : String(data)) as RawMessage;
        } catch (err) {
            this.logger.debug('invalid WebSocket message', err);
            return;
        }
        if (!msg || typeof msg.MessageType !== 'string') return;

        if (msg.MessageType === 'ForceKeepAlive') {
            const seconds = Number(msg.Data) || 60;
            this.startKeepAlive(seconds * 1000 / 2);
        } else if (msg.MessageType === 'SyncPlayCommand' || msg.MessageType === 'SyncPlayGroupUpdate') {
            if (msg.MessageType === 'SyncPlayGroupUpdate') this.sniffSessionId(msg.Data);
            for (const l of this.listeners.slice(0)) {
                try {
                    l(msg as InboundMessage);
                } catch (err) {
                    this.logger.error('listener failed', err);
                }
            }
        }
        for (const l of this.rawListeners.slice(0)) {
            try {
                l(msg);
            } catch (err) {
                this.logger.error('raw listener failed', err);
            }
        }
    }

    /** Guest fallback: unique user name → own session id from a HybridState snapshot. */
    private sniffSessionId(data: unknown): void {
        if (this.sessionId || !this.opts.userName) return;
        const update = data as { Type?: string; Data?: { Members?: Array<{ SessionId: string; UserName: string }> } } | null;
        if (!update || update.Type !== 'HybridState' || !update.Data || !update.Data.Members) return;
        const mine = update.Data.Members.filter(m => m.UserName === this.opts.userName);
        if (mine.length === 1) this.sessionId = mine[0].SessionId;
    }

    /** Sets the own session id explicitly (when known by other means). */
    setSessionId(id: string | null): void {
        this.sessionId = id;
    }

    private startKeepAlive(intervalMs: number): void {
        this.stopKeepAlive();
        this.keepAliveMs = Math.max(1000, intervalMs);
        this.sendKeepAlive();
        const loop = () => {
            this.keepAliveTimer = this.scheduler.setTimeout(() => {
                this.keepAliveTimer = null;
                this.sendKeepAlive();
                if (this.socket) loop();
            }, this.keepAliveMs);
        };
        loop();
    }

    private stopKeepAlive(): void {
        if (this.keepAliveTimer !== null) {
            this.scheduler.clearTimeout(this.keepAliveTimer);
            this.keepAliveTimer = null;
        }
    }

    private sendKeepAlive(): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== WS_OPEN) return;
        try {
            socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
        } catch (err) {
            this.logger.debug('KeepAlive send failed', err);
        }
    }

    private setStatus(status: ConnectionStatus): void {
        if (status === this.statusValue) return;
        this.statusValue = status;
        for (const l of this.statusListeners.slice(0)) l(status);
    }
}

function detach(socket: WebSocketLike): void {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
}
