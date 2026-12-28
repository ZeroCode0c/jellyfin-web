// @vitest-environment node
import { describe, expect, it } from 'vitest';

/* eslint-disable sonarjs/no-clear-text-protocols -- LAN servers commonly use plain http */
import { buildAuthHeader, HttpError, joinUrl, toWebSocketUrl, type FetchInitLike, type FetchLike } from './http';
import { buildInviteUrl, parseInviteUrl, redeemInvite } from './invite';

describe('parseInviteUrl', () => {
    it.each([
        ['https://media.example.com/web/#/syncplay/join?invite=AbC-_12', 'https://media.example.com', 'AbC-_12'],
        ['https://example.com/jellyfin/web/#/syncplay/join?invite=TOK', 'https://example.com/jellyfin', 'TOK'],
        ['http://192.168.1.5:8096/web/index.html#/syncplay/join?invite=x%2By', 'http://192.168.1.5:8096', 'x+y'],
        ['https://host/web/#/syncplay/join?foo=1&invite=T2', 'https://host', 'T2'],
        ['https://host/#/syncplay/join?invite=T3', 'https://host', 'T3'],
        ['https://host/base/web/?invite=T4#/syncplay/join', 'https://host/base', 'T4'],
        ['  https://host/web/#/syncplay/join?invite=T5  ', 'https://host', 'T5']
    ])('%s', (url, baseUrl, token) => {
        expect(parseInviteUrl(url)).toEqual({ baseUrl, token });
    });

    it.each([
        'not a url',
        'ftp://host/web/#/syncplay/join?invite=x',
        'https://host/web/#/syncplay/join',
        'https://host/web/#/syncplay/join?invite=',
        'https:///web/#/syncplay/join?invite=x'
    ])('rejects %s', (url) => {
        expect(() => parseInviteUrl(url)).toThrow();
    });

    it('round-trips with buildInviteUrl', () => {
        const url = buildInviteUrl('https://host/base/', 'a+b');
        expect(url).toBe('https://host/base/web/#/syncplay/join?invite=a%2Bb');
        expect(parseInviteUrl(url)).toEqual({ baseUrl: 'https://host/base', token: 'a+b' });
        expect(buildInviteUrl('https://host/', 't', '/web/#/syncplay/join?invite=t')).toBe('https://host/web/#/syncplay/join?invite=t');
    });
});

describe('http helpers', () => {
    it('builds the MediaBrowser authorization header', () => {
        const id = { client: 'syncplay-mpv', deviceName: 'Mi PC', deviceId: 'dev1', version: '1.0' };
        expect(buildAuthHeader(id)).toBe('MediaBrowser Client="syncplay-mpv", Device="Mi%20PC", DeviceId="dev1", Version="1.0"');
        expect(buildAuthHeader(id, 'tok')).toMatch(/, Token="tok"$/);
    });

    it('joins URLs and derives the WebSocket URL', () => {
        expect(joinUrl('https://h/base//', '/SyncPlay/New')).toBe('https://h/base/SyncPlay/New');
        expect(toWebSocketUrl('https://h/base/')).toBe('wss://h/base');
        expect(toWebSocketUrl('http://h:8096')).toBe('ws://h:8096');
    });
});

describe('redeemInvite', () => {
    it('posts anonymously and returns the result', async () => {
        const calls: Array<[string, FetchInitLike]> = [];
        const fetch: FetchLike = (url, init) => {
            calls.push([url, init]);
            return Promise.resolve({
                ok: true, status: 200, statusText: 'OK',
                text: () => Promise.resolve(JSON.stringify({ AccessToken: 'at', UserId: 'u', UserName: 'Ana', ServerId: 's', GroupId: 'g', ExpiresAt: '2026-01-01T00:00:00Z' }))
            });
        };
        const res = await redeemInvite('https://host/', 'TOK', 'Ana', { client: 'c', deviceName: 'd', deviceId: 'id', version: 'v', fetch });
        expect(res.AccessToken).toBe('at');
        expect(calls[0][0]).toBe('https://host/SyncPlay/Invites/Redeem');
        expect(calls[0][1].method).toBe('POST');
        expect(JSON.parse(calls[0][1].body!)).toEqual({ Token: 'TOK', DisplayName: 'Ana' });
        expect(calls[0][1].headers.Authorization).not.toMatch(/Token=/);
        expect(calls[0][1].headers['Content-Type']).toBe('application/json');
    });

    it('throws HttpError on failure', async () => {
        const fetch: FetchLike = () => Promise.resolve({ ok: false, status: 403, statusText: 'Forbidden', text: () => Promise.resolve('') });
        const err = await redeemInvite('https://h', 'x', 'y', { client: 'c', deviceName: 'd', deviceId: 'i', version: 'v', fetch }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(HttpError);
        expect((err as HttpError).status).toBe(403);
    });
});
/* eslint-enable sonarjs/no-clear-text-protocols */
