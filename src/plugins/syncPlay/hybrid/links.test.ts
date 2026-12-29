/* eslint-disable sonarjs/no-clear-text-protocols -- LAN servers commonly use plain http */
import { describe, expect, it } from 'vitest';

import { buildInviteUrl, buildMpvInviteUrl, getQueryParam, hybridPlayerPath, isHybridGroup, resolveGuestServer, serverBaseFromPageUrl } from './links';

describe('hybridPlayerPath', () => {
    it('builds router paths', () => {
        expect(hybridPlayerPath()).toBe('/syncplay/hybrid');
        expect(hybridPlayerPath({ create: true })).toBe('/syncplay/hybrid?create=1');
        expect(hybridPlayerPath({ groupId: 'a b', invite: true, item: 'x&y' }))
            .toBe('/syncplay/hybrid?groupId=a%20b&invite=1&item=x%26y');
        expect(hybridPlayerPath({ create: true, item: 'x', positionTicks: 50 })).toBe('/syncplay/hybrid?create=1&item=x&position=50');
    });
});

describe('isHybridGroup', () => {
    it('only accepts Mode = Hybrid', () => {
        expect(isHybridGroup({ Mode: 'Hybrid' })).toBe(true);
        expect(isHybridGroup({ Mode: 'Classic' })).toBe(false);
        expect(isHybridGroup({})).toBe(false);
        expect(isHybridGroup(null)).toBe(false);
    });
});

describe('buildInviteUrl', () => {
    const invite = { Token: 'tok_-123', JoinPath: 'web/#/syncplay/join?invite=tok_-123' };

    it('joins the server address and the relative JoinPath', () => {
        expect(buildInviteUrl('https://media.example.org', invite))
            .toBe('https://media.example.org/web/#/syncplay/join?invite=tok_-123');
    });

    it('keeps a base path and tolerates slashes on both sides', () => {
        expect(buildInviteUrl('https://example.org/jellyfin/', { ...invite, JoinPath: '/' + invite.JoinPath }))
            .toBe('https://example.org/jellyfin/web/#/syncplay/join?invite=tok_-123');
    });

    it('falls back to the canonical join path without JoinPath', () => {
        expect(buildInviteUrl('http://10.0.0.2:8096', { Token: 'a+b', JoinPath: '' }))
            .toBe('http://10.0.0.2:8096/web/#/syncplay/join?invite=a%2Bb');
    });

    it('returns an absolute JoinPath unchanged', () => {
        expect(buildInviteUrl('http://x', { Token: 't', JoinPath: 'https://y/web/#/syncplay/join?invite=t' }))
            .toBe('https://y/web/#/syncplay/join?invite=t');
    });
});

describe('getQueryParam', () => {
    it('reads router search strings', () => {
        expect(getQueryParam('?invite=abc&server=http%3A%2F%2Fh%3A8096', 'invite')).toBe('abc');
        expect(getQueryParam('?invite=abc&server=http%3A%2F%2Fh%3A8096', 'server')).toBe('http://h:8096');
        expect(getQueryParam('invite=', 'invite')).toBe('');
        expect(getQueryParam('?flag', 'flag')).toBe('');
        expect(getQueryParam('?a=1', 'invite')).toBeNull();
        expect(getQueryParam('', 'invite')).toBeNull();
    });
});

describe('serverBaseFromPageUrl', () => {
    it.each([
        [ 'https://host/web/#/syncplay/join?invite=T', 'https://host' ],
        [ 'https://host/web/index.html#/syncplay/join?invite=T', 'https://host' ],
        [ 'https://host/base/web/#/syncplay/join?invite=T', 'https://host/base' ],
        [ 'http://192.168.1.5:8096/web/?x=1#/syncplay/join', 'http://192.168.1.5:8096' ],
        [ 'http://localhost:8080/#/syncplay/join?invite=T', 'http://localhost:8080' ]
    ])('%s -> %s', (url, base) => {
        expect(serverBaseFromPageUrl(url)).toBe(base);
    });

    it('round-trips with buildInviteUrl', () => {
        for (const server of [ 'https://a.example', 'https://a.example/sub/path', 'http://h:8096' ]) {
            const url = buildInviteUrl(server, { Token: 'X', JoinPath: 'web/#/syncplay/join?invite=X' });
            expect(serverBaseFromPageUrl(url)).toBe(server);
            expect(getQueryParam(url.split('?')[1], 'invite')).toBe('X');
        }
    });
});

describe('resolveGuestServer', () => {
    const pageUrl = 'https://host/base/web/#/syncplay/join?invite=T';

    it('prefers an explicit http(s) server parameter', () => {
        expect(resolveGuestServer({ serverParam: 'http://other:8096/', knownServer: 'https://known', pageUrl }))
            .toBe('http://other:8096');
    });

    it('ignores non-http server parameters', () => {
        // eslint-disable-next-line sonarjs/code-eval
        expect(resolveGuestServer({ serverParam: 'javascript:alert(1)', knownServer: null, pageUrl }))
            .toBe('https://host/base');
    });

    it('uses the configured ApiClient of this origin, then the page URL', () => {
        expect(resolveGuestServer({ knownServer: 'https://known/', pageUrl })).toBe('https://known');
        expect(resolveGuestServer({ pageUrl })).toBe('https://host/base');
    });
});
/* eslint-enable sonarjs/no-clear-text-protocols */

describe('the link that hands somebody straight to mpv', () => {
    it('is an ordinary https link, so it survives being pasted anywhere', () => {
        expect(buildMpvInviteUrl('https://media.example.org', 'tok_-123', 'item-1'))
            .toBe('https://media.example.org/web/#/syncplay/mpv?invite=tok_-123&item=item-1');
    });

    it('keeps a server under a path, and needs no item', () => {
        expect(buildMpvInviteUrl('https://example.org/jellyfin/', 'tok'))
            .toBe('https://example.org/jellyfin/web/#/syncplay/mpv?invite=tok');
    });

    it('escapes a token that is not url-safe', () => {
        expect(buildMpvInviteUrl('https://10.0.0.2:8096', 'a+b'))
            .toBe('https://10.0.0.2:8096/web/#/syncplay/mpv?invite=a%2Bb');
    });
});
