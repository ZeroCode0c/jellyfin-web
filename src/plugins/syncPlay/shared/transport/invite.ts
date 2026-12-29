/**
 * Invite helpers: redeem (anonymous), parse and build invite links, create/list/revoke.
 */
import type { InviteCreateRequest, InviteInfo, InviteRedeemRequest, InviteRedeemResult, Transport } from '../contracts';
import { buildAuthHeader, globalFetch, joinUrl, normalizeBaseUrl, requestJson, type ClientIdentity, type FetchLike } from './http';

export const INVITE_REDEEM_PATH = 'SyncPlay/Invites/Redeem';
export const INVITES_PATH = 'SyncPlay/Invites';
export const INVITE_HANDOVER_PATH = 'SyncPlay/Invites/Handover';
export const INVITE_JOIN_ROUTE = '/web/#/syncplay/join';

export interface InviteDevice extends ClientIdentity {
    /** Optional fetch override (tests). */
    fetch?: FetchLike;
}

/**
 * Redeems an invite token (anonymous call: Authorization header without Token).
 * The result's AccessToken is then used for the WebSocket and every other call.
 */
export function redeemInvite(baseUrl: string, token: string, displayName: string, device: InviteDevice): Promise<InviteRedeemResult> {
    const fetchImpl = device.fetch || globalFetch();
    const body: InviteRedeemRequest = { Token: token, DisplayName: displayName };
    return requestJson<InviteRedeemResult>(fetchImpl, 'POST', joinUrl(baseUrl, INVITE_REDEEM_PATH), {
        'Authorization': buildAuthHeader(device),
        'Accept': 'application/json'
    }, body);
}

export interface ParsedInvite {
    baseUrl: string;
    token: string;
}

/**
 * Parses links like `https://host[/base]/web/#/syncplay/join?invite=TOKEN`
 * (also `…/web/index.html#/…`, without `/web`, or with `?invite=` before the hash).
 * Throws on invalid links.
 */
export function parseInviteUrl(url: string): ParsedInvite {
    const trimmed = (url || '').trim();
    const scheme = /^https?:\/\//i.exec(trimmed);
    if (!scheme) throw new Error(`Invalid invite URL: ${url}`);
    const hashAt = trimmed.indexOf('#');
    const beforeHash = hashAt === -1 ? trimmed : trimmed.slice(0, hashAt);
    const hash = hashAt === -1 ? '' : trimmed.slice(hashAt);
    const queryAt = beforeHash.indexOf('?');
    const beforeQuery = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
    const query = queryAt === -1 ? '' : beforeHash.slice(queryAt);
    const pathAt = beforeQuery.indexOf('/', scheme[0].length);
    const origin = pathAt === -1 ? beforeQuery : beforeQuery.slice(0, pathAt);
    let path = pathAt === -1 ? '' : beforeQuery.slice(pathAt);
    if (origin.length <= scheme[0].length) throw new Error(`Invalid invite URL: ${url}`);

    let token = readParam(hash, 'invite') || readParam(query, 'invite');
    if (!token) throw new Error(`Invite token missing in URL: ${url}`);
    token = decodeURIComponent(token);

    // Strip the web client part of the path to get the server base URL.
    path = normalizeBaseUrl(path);
    path = stripSuffix(path, '/index.html');
    path = stripSuffix(normalizeBaseUrl(path), '/web');
    // A link without hash routing, e.g. https://host/base/syncplay/join?invite=…
    path = stripSuffix(path, '/syncplay/join');

    return { baseUrl: normalizeBaseUrl(origin + path), token };
}

/** Builds an invite link from the server base URL (or uses InviteInfo.JoinPath when given). */
export function buildInviteUrl(baseUrl: string, token: string, joinPath?: string | null): string {
    if (joinPath) {
        if (/^https?:\/\//i.test(joinPath)) return joinPath;
        return normalizeBaseUrl(baseUrl) + (joinPath.startsWith('/') ? '' : '/') + joinPath;
    }
    return `${normalizeBaseUrl(baseUrl)}${INVITE_JOIN_ROUTE}?invite=${encodeURIComponent(token)}`;
}

export function createInvite(transport: Pick<Transport, 'post'>, req: InviteCreateRequest): Promise<InviteInfo> {
    return transport.post<InviteInfo>(INVITES_PATH, req);
}

/**
 * Asks for a handover invite: a single-use, short-lived token that lets another player of this
 * same user's — the mpv client — pick the group up without being told any credentials. Redeeming
 * it authenticates as this user, not as a guest.
 */
export function createHandoverInvite(transport: Pick<Transport, 'post'>, groupId: string): Promise<InviteInfo> {
    return transport.post<InviteInfo>(INVITE_HANDOVER_PATH, { GroupId: groupId });
}

export function listInvites(transport: Pick<Transport, 'get'>, groupId: string): Promise<InviteInfo[]> {
    return transport.get<InviteInfo[]>(`${INVITES_PATH}?groupId=${encodeURIComponent(groupId)}`);
}

function stripSuffix(value: string, suffix: string): string {
    return value.toLowerCase().endsWith(suffix) ?
        value.slice(0, value.length - suffix.length) :
        value;
}

function readParam(fragment: string, name: string): string | null {
    const q = fragment.indexOf('?');
    const search = q === -1 ? fragment.replace(/^[?#]/, '') : fragment.slice(q + 1);
    for (const pair of search.split('&')) {
        const eq = pair.indexOf('=');
        const key = eq === -1 ? pair : pair.slice(0, eq);
        if (key === name) return eq === -1 ? '' : pair.slice(eq + 1);
    }
    return null;
}
