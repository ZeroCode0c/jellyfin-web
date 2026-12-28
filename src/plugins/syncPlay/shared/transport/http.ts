/**
 * Minimal structural types for global `fetch` and `WebSocket` (present in browsers and Node 24),
 * so shared/ typechecks without DOM lib types.
 */

export interface FetchResponseLike {
    ok: boolean;
    status: number;
    statusText: string;
    text(): Promise<string>;
}

export interface FetchInitLike {
    method: string;
    headers: Record<string, string>;
    body?: string;
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface WebSocketMessageEventLike { data: unknown }

export interface WebSocketLike {
    readonly readyState: number;
    onopen: ((ev: unknown) => void) | null;
    onmessage: ((ev: WebSocketMessageEventLike) => void) | null;
    onclose: ((ev: unknown) => void) | null;
    onerror: ((ev: unknown) => void) | null;
    send(data: string): void;
    close(code?: number, reason?: string): void;
}

export type WebSocketCtorLike = new (url: string) => WebSocketLike;

export const WS_OPEN = 1;

interface GlobalWithNet {
    fetch?: FetchLike;
    WebSocket?: WebSocketCtorLike;
}

export function globalFetch(): FetchLike {
    const g = globalThis as unknown as GlobalWithNet;
    if (typeof g.fetch !== 'function') throw new Error('global fetch is not available');
    const f = g.fetch;
    return (url, init) => f(url, init);
}

export function globalWebSocket(): WebSocketCtorLike {
    const g = globalThis as unknown as GlobalWithNet;
    if (typeof g.WebSocket !== 'function') throw new Error('global WebSocket is not available');
    return g.WebSocket;
}

export class HttpError extends Error {
    constructor(readonly status: number, readonly statusText: string, readonly path: string, readonly body: string) {
        super(`HTTP ${status} ${statusText} for ${path}`);
        this.name = 'HttpError';
        // ES5 target: restore the prototype chain for instanceof.
        Object.setPrototypeOf(this, HttpError.prototype);
    }
}

/** Identity of this client, used for the `Authorization: MediaBrowser ...` header. */
export interface ClientIdentity {
    client: string;
    deviceName: string;
    deviceId: string;
    version: string;
}

export function buildAuthHeader(id: ClientIdentity, token?: string | null): string {
    const parts = [
        `Client="${encodeURIComponent(id.client)}"`,
        `Device="${encodeURIComponent(id.deviceName)}"`,
        `DeviceId="${encodeURIComponent(id.deviceId)}"`,
        `Version="${encodeURIComponent(id.version)}"`
    ];
    if (token) parts.push(`Token="${encodeURIComponent(token)}"`);
    return 'MediaBrowser ' + parts.join(', ');
}

/** Strips trailing slashes. */
export function normalizeBaseUrl(baseUrl: string): string {
    let end = baseUrl.length;
    while (end > 0 && baseUrl.charAt(end - 1) === '/') end--;
    return baseUrl.slice(0, end);
}

export function joinUrl(baseUrl: string, path: string): string {
    let start = 0;
    while (start < path.length && path.charAt(start) === '/') start++;
    return normalizeBaseUrl(baseUrl) + '/' + path.slice(start);
}

/** http(s)://host/base → ws(s)://host/base */
export function toWebSocketUrl(baseUrl: string): string {
    return normalizeBaseUrl(baseUrl).replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
}

/** Performs a JSON request; resolves undefined on 204 / empty body. */
export async function requestJson<T>(
    fetchImpl: FetchLike,
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: unknown
): Promise<T> {
    const init: FetchInitLike = { method, headers: { ...headers } };
    if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers['Content-Type'] = 'application/json';
    }
    const res = await fetchImpl(url, init);
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, res.statusText, url, text);
    if (!text) return undefined as unknown as T;
    try {
        return JSON.parse(text) as T;
    } catch {
        return text as unknown as T;
    }
}
