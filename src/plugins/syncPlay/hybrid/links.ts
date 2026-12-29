/**
 * URL helpers of the hybrid SyncPlay pages (router paths, invite links, guest base URL).
 * Pure functions, unit tested.
 */
import type { InviteInfo } from '../shared/contracts';

export const HYBRID_PLAYER_ROUTE = 'syncplay/hybrid';
export const HYBRID_JOIN_ROUTE = 'syncplay/join';
export const HYBRID_MPV_ROUTE = 'syncplay/mpv';

export interface HybridPlayerParams {
    groupId?: string | null;
    /** Create a new hybrid group on arrival. */
    create?: boolean;
    /** Create an invite and show it once joined. */
    invite?: boolean;
    /** Library item the user was watching, to go on with the group. */
    item?: string | null;
    /** Where the user was in `item`. */
    positionTicks?: number;
}

/** Router path (without '#') of the logged-in hybrid player page. */
export function hybridPlayerPath(params: HybridPlayerParams = {}): string {
    const query: string[] = [];
    if (params.groupId) query.push(`groupId=${encodeURIComponent(params.groupId)}`);
    if (params.create) query.push('create=1');
    if (params.invite) query.push('invite=1');
    if (params.item) query.push(`item=${encodeURIComponent(params.item)}`);
    if (params.item && params.positionTicks) query.push(`position=${params.positionTicks}`);
    return `/${HYBRID_PLAYER_ROUTE}${query.length ? '?' + query.join('&') : ''}`;
}

/** True for groups created with `Mode: "Hybrid"` (the SDK type does not know `Mode` yet). */
export function isHybridGroup(group: unknown): boolean {
    return !!group && (group as { Mode?: unknown }).Mode === 'Hybrid';
}

/** Removes trailing '/' characters (no regex: avoids backtracking lint). */
export function trimTrailingSlashes(s: string): string {
    let end = s.length;
    while (end > 0 && s.charAt(end - 1) === '/') end--;
    return s.substring(0, end);
}

/** Removes leading '/' characters. */
export function trimLeadingSlashes(s: string): string {
    let start = 0;
    while (start < s.length && s.charAt(start) === '/') start++;
    return s.substring(start);
}

/** `base` + '/' + `path` with exactly one slash between them. */
export function joinUrl(base: string, path: string): string {
    return `${trimTrailingSlashes(base)}/${trimLeadingSlashes(path)}`;
}

const trimSlashes = trimTrailingSlashes;

/**
 * Absolute invite link: server address + `InviteInfo.JoinPath` ("web/#/syncplay/join?invite=TOKEN").
 * Falls back to the canonical path when the server did not send JoinPath.
 */
export function buildInviteUrl(serverAddress: string, invite: Pick<InviteInfo, 'Token' | 'JoinPath'>): string {
    const joinPath = invite.JoinPath || `web/#/${HYBRID_JOIN_ROUTE}?invite=${encodeURIComponent(invite.Token)}`;
    if (/^https?:\/\//i.test(joinPath)) return joinPath;
    return joinUrl(serverAddress, joinPath);
}

/**
 * Absolute link that hands somebody straight to the mpv client: one step, no account, no web
 * room. It is an ordinary https link so it survives being pasted anywhere — a `syncplay-mpv://`
 * link is not something a chat window will turn into a link — and the page it opens does nothing
 * but pass the invite on to the client.
 */
export function buildMpvInviteUrl(serverAddress: string, token: string, itemId?: string | null): string {
    const item = itemId ? `&item=${encodeURIComponent(itemId)}` : '';
    const query = `invite=${encodeURIComponent(token)}${item}`;
    return joinUrl(serverAddress, `web/#/${HYBRID_MPV_ROUTE}?${query}`);
}

/** Reads a query parameter from a router `location.search` string. */
export function getQueryParam(search: string, name: string): string | null {
    const query = search.startsWith('?') ? search.substring(1) : search;
    for (const part of query.split('&')) {
        const eq = part.indexOf('=');
        const key = eq >= 0 ? part.substring(0, eq) : part;
        if (key && decodeURIComponent(key) === name) {
            return eq >= 0 ? decodeURIComponent(part.substring(eq + 1).replace(/\+/g, ' ')) : '';
        }
    }
    return null;
}

/**
 * Server base URL for the guest page, from the page URL itself:
 * `https://host/base/web/index.html#/...` → `https://host/base`.
 */
export function serverBaseFromPageUrl(pageUrl: string): string {
    let base = pageUrl.split('#')[0].split('?')[0];
    base = base.replace(/\/index\.html$/i, '');
    base = trimSlashes(base);
    base = base.replace(/\/web$/i, '');
    return trimSlashes(base);
}

export interface GuestServerSources {
    /** `server=` query parameter of the join route (explicit override, e.g. dev server). */
    serverParam?: string | null;
    /** Address of an already configured ApiClient on this origin, if any. */
    knownServer?: string | null;
    /** `window.location.href`. */
    pageUrl: string;
}

/** Picks the server base URL for a guest without a stored login. */
export function resolveGuestServer({ serverParam, knownServer, pageUrl }: GuestServerSources): string {
    if (serverParam && /^https?:\/\//i.test(serverParam)) return trimSlashes(serverParam);
    if (knownServer) return trimSlashes(knownServer);
    return serverBaseFromPageUrl(pageUrl);
}
