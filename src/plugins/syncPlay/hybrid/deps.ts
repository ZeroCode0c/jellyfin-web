/**
 * Adapter between the hybrid SyncPlay web UI and the shared core (web-core, `../shared/**`)
 * and the browser media helpers (web-media, `../media/**`).
 *
 * The UI only imports from this module. Once web-core and web-media are merged, everything
 * marked `TEMP until web-core/web-media merge` below is deleted and replaced by:
 *
 *   export { HybridSyncSession } from '../shared/HybridSyncSession';
 *   export { FetchTransport } from '../shared/transport/FetchTransport';
 *   export { redeemInvite, parseInviteUrl } from '../shared/transport/invite';
 *   export { spqh1 } from '../shared/hash/spqh1';
 *   export { probeLocalFile } from '../media/probe';
 *   export type { LocalFileReport } from '../media/probe';
 *   export { prepareLocalFile } from '../media/prepareLocalFile';
 *   export type { PreparedMedia } from '../media/prepareLocalFile';
 *   export { createAlignmentCapture } from '../media/alignmentCapture';
 *
 * The factory helpers at the bottom (createTransport, createSession, connectTransport,
 * closeTransport) stay.
 */
import {
    type ContentDescriptor,
    type GroupUpdate,
    type HybridGroupState,
    type HybridSessionEvents,
    type HybridSessionOptions,
    type HybridSyncSessionApi,
    type InboundMessage,
    type InviteRedeemResult,
    type LeaderInfo,
    type MediaSourceKind,
    type MemberSourceStatus,
    type PlayQueueUpdate,
    type SendCommand,
    TICKS_PER_MS,
    type TimeSample,
    type Transport
} from '../shared/contracts';
import { joinUrl, trimTrailingSlashes } from './links';

/** Options of `new FetchTransport(...)` (spec §7). */
export interface FetchTransportOptions {
    baseUrl: string;
    accessToken: string;
    deviceId: string;
    deviceName: string;
    client: string;
    version: string;
}

/** Device identity sent in the `Authorization: MediaBrowser ...` header. */
export interface DeviceInfo {
    deviceId: string;
    deviceName: string;
    client: string;
    version: string;
}

/** A transport with an optional lifecycle (FetchTransport opens its WebSocket in `connect`). */
export interface HostTransport extends Transport {
    connect?(): Promise<void>;
    close?(): void | Promise<void>;
}

/** Result of `probeLocalFile` (spec §8). */
export interface LocalFileReport {
    container: string | null;
    videoCodec: string | null;
    audioCodec: string | null;
    durationMs: number | null;
    playable: 'native' | 'remux' | 'remux-audio' | 'unsupported';
    reason?: string;
}

/** Result of `prepareLocalFile` (spec §8). */
export interface PreparedMedia {
    attach(video: HTMLVideoElement): Promise<void>;
    durationMs: number | null;
    mode: LocalFileReport['playable'];
    dispose(): void;
}

/* ============================================================================================
 * TEMP until web-core/web-media merge — local fallbacks with the exact names of the spec.
 * They are intentionally simple (no time sync, no drift correction, native playback only).
 * ========================================================================================== */

// TEMP until web-core/web-media merge
const buildAuthHeader = (device: DeviceInfo, token?: string) => {
    const q = (v: string) => v.replace(/"/g, '');
    let header = `MediaBrowser Client="${q(device.client)}", Device="${encodeURIComponent(device.deviceName)}", DeviceId="${q(device.deviceId)}", Version="${q(device.version)}"`;
    if (token) header += `, Token="${q(token)}"`;
    return header;
};

// TEMP until web-core/web-media merge
async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
        const error = new Error(`HTTP ${response.status} for ${url}`) as Error & { status?: number };
        error.status = response.status;
        throw error;
    }
    const text = response.status === 204 ? '' : await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
}

/** TEMP until web-core/web-media merge: minimal fetch + WebSocket transport. */
export class FetchTransport implements HostTransport {
    private readonly listeners: Array<(msg: InboundMessage) => void> = [];
    private socket: WebSocket | null = null;
    private keepAlive: ReturnType<typeof setInterval> | null = null;
    private sessionId: string | null = null;
    private closed = false;

    constructor(private readonly options: FetchTransportOptions) {}

    private headers(json: boolean): Record<string, string> {
        const headers: Record<string, string> = { Authorization: buildAuthHeader(this.options, this.options.accessToken) };
        if (json) headers['Content-Type'] = 'application/json';
        return headers;
    }

    post<T = unknown>(path: string, body?: unknown): Promise<T> {
        return requestJson<T>(joinUrl(this.options.baseUrl, path), {
            method: 'POST',
            headers: this.headers(true),
            body: JSON.stringify(body ?? {})
        });
    }

    get<T = unknown>(path: string): Promise<T> {
        return requestJson<T>(joinUrl(this.options.baseUrl, path), { headers: this.headers(false) });
    }

    async timeSample(): Promise<TimeSample> {
        const requestSent = new Date();
        const res = await this.get<{ RequestReceptionTime: string; ResponseTransmissionTime: string }>('GetUtcTime');
        return {
            requestSent,
            requestReceived: new Date(res.RequestReceptionTime),
            responseSent: new Date(res.ResponseTransmissionTime),
            responseReceived: new Date()
        };
    }

    onMessage(cb: (msg: InboundMessage) => void): () => void {
        this.listeners.push(cb);
        return () => {
            const i = this.listeners.indexOf(cb);
            if (i >= 0) this.listeners.splice(i, 1);
        };
    }

    getSessionId(): string | null {
        return this.sessionId;
    }

    connect(): Promise<void> {
        this.closed = false;
        return new Promise<void>((resolve, reject) => {
            const wsUrl = joinUrl(this.options.baseUrl.replace(/^http/i, 'ws'), 'socket')
                + `?api_key=${encodeURIComponent(this.options.accessToken)}&deviceId=${encodeURIComponent(this.options.deviceId)}`;
            const socket = new WebSocket(wsUrl);
            this.socket = socket;
            socket.onopen = () => {
                this.fetchSessionId().then(resolve, resolve);
            };
            socket.onerror = () => reject(new Error('WebSocket error'));
            socket.onmessage = (ev: MessageEvent) => this.handleMessage(String(ev.data));
            socket.onclose = () => {
                if (this.keepAlive) clearInterval(this.keepAlive);
                this.keepAlive = null;
                if (!this.closed) this.scheduleReconnect();
            };
        });
    }

    private scheduleReconnect() {
        setTimeout(() => {
            this.connect().catch(() => undefined);
        }, 3000);
    }

    private async fetchSessionId(): Promise<void> {
        try {
            const sessions = await this.get<Array<{ Id: string }>>(`Sessions?deviceId=${encodeURIComponent(this.options.deviceId)}`);
            this.sessionId = sessions?.[0]?.Id ?? null;
        } catch {
            // session id stays unknown
        }
    }

    close(): void {
        this.closed = true;
        if (this.keepAlive) clearInterval(this.keepAlive);
        this.socket?.close();
        this.socket = null;
    }

    private handleMessage(raw: string) {
        let msg: { MessageType: string; Data?: unknown };
        try {
            msg = JSON.parse(raw);
        } catch {
            return;
        }
        if (msg.MessageType === 'ForceKeepAlive') {
            const seconds = Number(msg.Data) || 60;
            this.sendKeepAlive();
            if (this.keepAlive) clearInterval(this.keepAlive);
            this.keepAlive = setInterval(() => this.sendKeepAlive(), seconds * 500);
        } else if (msg.MessageType === 'SyncPlayCommand' || msg.MessageType === 'SyncPlayGroupUpdate') {
            this.listeners.slice().forEach(cb => {
                cb(msg as InboundMessage);
            });
        }
    }

    private sendKeepAlive() {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ MessageType: 'KeepAlive' }));
    }
}

/** TEMP until web-core/web-media merge. */
export async function redeemInvite(
    baseUrl: string,
    token: string,
    displayName: string,
    device: DeviceInfo
): Promise<InviteRedeemResult> {
    return requestJson<InviteRedeemResult>(joinUrl(baseUrl, 'SyncPlay/Invites/Redeem'), {
        method: 'POST',
        headers: { Authorization: buildAuthHeader(device), 'Content-Type': 'application/json' },
        body: JSON.stringify({ Token: token, DisplayName: displayName })
    });
}

/** TEMP until web-core/web-media merge: `https://host[/base]/web/#/syncplay/join?invite=TOKEN`. */
export function parseInviteUrl(url: string): { baseUrl: string; token: string } {
    const hashIndex = url.indexOf('#');
    const beforeHash = hashIndex >= 0 ? url.substring(0, hashIndex) : url;
    const hash = hashIndex >= 0 ? url.substring(hashIndex + 1) : '';
    const queryIndex = hash.indexOf('?');
    const query = queryIndex >= 0 ? hash.substring(queryIndex + 1) : (beforeHash.split('?')[1] ?? '');
    const match = /(?:^|&)invite=([^&]*)/.exec(query);
    if (!match) throw new Error('Invite URL without invite token');
    let base = trimTrailingSlashes(beforeHash.split('?')[0]);
    base = base.replace(/\/index\.html$/i, '').replace(/\/web$/i, '');
    return { baseUrl: base, token: decodeURIComponent(match[1]) };
}

/** TEMP until web-core/web-media merge: SPQH1 (spec §4) with 32-bit halves (no BigInt in ES2015 lib). */
export async function spqh1(read: (offset: number, length: number) => Promise<Uint8Array>, size: number): Promise<string> {
    let lo = size % 0x100000000;
    let hi = Math.floor(size / 0x100000000) % 0x100000000;
    const add = (wordLo: number, wordHi: number) => {
        const sumLo = lo + wordLo;
        lo = sumLo % 0x100000000;
        hi = (hi + wordHi + Math.floor(sumLo / 0x100000000)) % 0x100000000;
    };
    const addRegion = (bytes: Uint8Array) => {
        for (let i = 0; i < bytes.length; i += 8) {
            const b = (k: number) => (i + k < bytes.length ? bytes[i + k] : 0);
            add(b(0) + b(1) * 0x100 + b(2) * 0x10000 + b(3) * 0x1000000,
                b(4) + b(5) * 0x100 + b(6) * 0x10000 + b(7) * 0x1000000);
        }
    };
    const len = Math.min(65536, size);
    addRegion(await read(0, len));
    addRegion(await read(size - len, len));
    const hex = (n: number) => ('00000000' + n.toString(16)).slice(-8);
    return hex(hi) + hex(lo);
}

/** TEMP until web-core/web-media merge: native-only probe based on the MIME type and a <video> element. */
export async function probeLocalFile(file: File): Promise<LocalFileReport> {
    const video = document.createElement('video');
    const mime = file.type || (/\.webm$/i.test(file.name) ? 'video/webm' : 'video/mp4');
    const native = video.canPlayType(mime) !== '';
    const durationMs = await new Promise<number | null>(resolve => {
        const url = URL.createObjectURL(file);
        const done = (value: number | null) => {
            URL.revokeObjectURL(url);
            video.removeAttribute('src');
            resolve(value);
        };
        video.preload = 'metadata';
        video.onloadedmetadata = () => done(Number.isFinite(video.duration) ? video.duration * 1000 : null);
        video.onerror = () => done(null);
        video.src = url;
    });
    const playable = native && durationMs !== null ? 'native' : 'unsupported';
    return {
        container: (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? '').toLowerCase() || null,
        videoCodec: null,
        audioCodec: null,
        durationMs,
        playable,
        reason: playable === 'unsupported' ? 'native playback failed (remux not available yet)' : undefined
    };
}

/** TEMP until web-core/web-media merge: blob URL only. */
export async function prepareLocalFile(file: File, report: LocalFileReport): Promise<PreparedMedia> {
    let url: string | null = null;
    return {
        durationMs: report.durationMs,
        mode: 'native',
        attach: async (video: HTMLVideoElement) => {
            if (!url) url = URL.createObjectURL(file);
            video.src = url;
        },
        dispose: () => {
            if (url) URL.revokeObjectURL(url);
            url = null;
        }
    };
}

/** TEMP until web-core/web-media merge: alignment capture unavailable. */
export const createAlignmentCapture: (
    file: File,
    video: HTMLVideoElement
) => (localStartMs: number, seconds: number) => Promise<number[] | null> = () => () => Promise.resolve(null);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (payload: any) => void;

/**
 * TEMP until web-core/web-media merge: naive session (no time sync, no drift correction, no leader
 * heartbeats). Only meant to exercise the UI end to end before the real core lands.
 */
export class HybridSyncSession implements HybridSyncSessionApi {
    private readonly listeners: Record<string, Listener[] | undefined> = {};
    private unsubscribe: (() => void) | null = null;
    private currentItem: string | null = null;
    private source: MemberSourceStatus | null = null;
    state: HybridGroupState | null = null;

    constructor(private readonly options: HybridSessionOptions) {}

    get isLeader(): boolean {
        const id = this.options.transport.getSessionId();
        return !!id && this.state?.Leader?.SessionId === id;
    }

    async start(): Promise<void> {
        const t = this.options.transport;
        this.unsubscribe = t.onMessage(msg => {
            if (msg.MessageType === 'SyncPlayCommand') this.onCommand(msg.Data).catch(e => this.emit('error', e));
            else this.onGroupUpdate(msg.Data);
        });
        this.state = await t.get<HybridGroupState>('SyncPlay/Hybrid/State').catch(() => null);
        if (this.state) this.emit('state', this.state);
        await this.refreshContent();
    }

    async stop(): Promise<void> {
        this.unsubscribe?.();
        this.unsubscribe = null;
        await this.options.mediaLoader.unload();
    }

    requestPause(): Promise<void> { return this.options.transport.post('SyncPlay/Pause'); }
    requestUnpause(): Promise<void> { return this.options.transport.post('SyncPlay/Unpause'); }
    requestSeek(ms: number): Promise<void> { return this.options.transport.post('SyncPlay/Seek', { PositionTicks: Math.round(ms * TICKS_PER_MS) }); }
    requestNext(): Promise<void> { return this.options.transport.post('SyncPlay/NextItem', { PlaylistItemId: this.currentItem }); }
    requestPrevious(): Promise<void> { return this.options.transport.post('SyncPlay/PreviousItem', { PlaylistItemId: this.currentItem }); }
    setManualOffsetMs(ms: number): Promise<void> { return this.options.transport.post('SyncPlay/Hybrid/ManualOffset', { OffsetTicks: Math.round(ms * TICKS_PER_MS) }); }

    on<K extends keyof HybridSessionEvents>(event: K, cb: (payload: HybridSessionEvents[K]) => void): () => void {
        const list = (this.listeners[event] = this.listeners[event] ?? []);
        list.push(cb as Listener);
        return () => {
            const i = list.indexOf(cb as Listener);
            if (i >= 0) list.splice(i, 1);
        };
    }

    private emit<K extends keyof HybridSessionEvents>(event: K, payload: HybridSessionEvents[K]) {
        (this.listeners[event] ?? []).slice().forEach(cb => {
            (cb as (p: HybridSessionEvents[K]) => void)(payload);
        });
    }

    private toLocalMs(contentTicks: number) {
        const scale = this.source?.Scale || 1;
        return (contentTicks - (this.source?.OffsetTicks ?? 0)) / scale / TICKS_PER_MS;
    }

    private async refreshContent() {
        const content = await this.options.transport.get<ContentDescriptor[]>('SyncPlay/Hybrid/Content').catch(() => []);
        this.emit('content', content ?? []);
        const playing = (content ?? []).filter(c => c.IsPlaying)[0];
        if (!playing || playing.PlaylistItemId === this.currentItem) return;
        this.currentItem = playing.PlaylistItemId;
        const declaration = await this.options.resolveSource(playing);
        await this.options.transport.post('SyncPlay/Hybrid/Source', declaration);
        const kind: MediaSourceKind = declaration.Kind;
        await this.options.mediaLoader.load(
            kind === 'Local' ? { kind, playlistItemId: playing.PlaylistItemId } : { kind, playlistItemId: playing.PlaylistItemId, itemId: playing.ItemId },
            0
        );
        await this.options.transport.post('SyncPlay/Ready', {
            When: new Date().toISOString(),
            PositionTicks: 0,
            IsPlaying: false,
            PlaylistItemId: playing.PlaylistItemId
        });
    }

    private async onCommand(cmd: SendCommand) {
        const p = this.options.player;
        const target = cmd.PositionTicks === null ? null : this.toLocalMs(cmd.PositionTicks);
        if (cmd.Command === 'Unpause') {
            const elapsed = Math.max(0, Date.now() - new Date(cmd.When).getTime());
            if (target !== null) await p.seek(target + elapsed);
            await p.play();
        } else if (cmd.Command === 'Pause' || cmd.Command === 'Stop') {
            await p.pause();
            if (target !== null) await p.seek(target);
        } else if (cmd.Command === 'Seek') {
            if (target !== null) await p.seek(target);
        } else if (cmd.Command === 'Sync' && target !== null && !this.isLeader) {
            const expected = target + Math.max(0, Date.now() - new Date(cmd.When).getTime());
            const diff = expected - p.getPositionMs();
            this.emit('diff', diff);
            if (Math.abs(diff) > 1000) {
                this.emit('syncAction', 'SkipToSync');
                await p.seek(expected);
            }
        }
    }

    private onGroupUpdate(update: GroupUpdate) {
        this.emit('groupUpdate', update);
        if (update.Type === 'HybridState') {
            this.state = update.Data as HybridGroupState;
            this.emit('state', this.state);
        } else if (update.Type === 'LeaderChanged') {
            this.emit('leader', update.Data as LeaderInfo);
        } else if (update.Type === 'SourceStatus') {
            this.source = update.Data as MemberSourceStatus;
            this.emit('source', this.source);
        } else if (update.Type === 'PlayQueue') {
            this.emit('queue', update.Data as PlayQueueUpdate);
            this.refreshContent().catch(e => this.emit('error', e));
        }
    }
}

/* ============================== end of TEMP fallbacks ============================== */

/** Creates the transport (constructor or factory, whatever web-core ships). */
export function createTransport(options: FetchTransportOptions): HostTransport {
    return new FetchTransport(options) as HostTransport;
}

/** Opens the transport's WebSocket if it has an explicit lifecycle. */
export async function connectTransport(transport: HostTransport): Promise<void> {
    if (typeof transport.connect === 'function') await transport.connect();
}

/** Closes the transport if it has an explicit lifecycle. */
export async function closeTransport(transport: HostTransport): Promise<void> {
    if (typeof transport.close === 'function') await transport.close();
}

export function createSession(options: HybridSessionOptions): HybridSyncSessionApi {
    return new HybridSyncSession(options);
}
