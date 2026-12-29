import { describe, expect, it } from 'vitest';

import type { InviteInfo, Transport } from '../shared/contracts';
import { getOrCreateInvite } from './api';
import { bringToGroup, getWatching, type PlaybackLike } from './watch';

const playback = (over: Partial<PlaybackLike> = {}): PlaybackLike => ({
    isPlayingVideo: () => true,
    getCurrentPlayer: () => ({ isLocalPlayer: true }),
    // Like the PlaybackManager, which throws without a player.
    currentItem: player => {
        if (!player) throw new Error('player cannot be null');
        return { Id: 'ep1', Type: 'Episode' };
    },
    currentTime: () => 1234.5,
    ...over
});

function fakeTransport({ content = [], invites = [] }: { content?: unknown[]; invites?: unknown[] }) {
    const posts: Array<{ path: string; body: unknown }> = [];
    const transport = {
        get: (path: string) => Promise.resolve(path.startsWith('SyncPlay/Invites') ? invites : content),
        post: (path: string, body: unknown) => {
            posts.push({ path, body });
            return Promise.resolve({ Token: 'new' });
        }
    } as unknown as Transport;
    return { transport, posts };
}

describe('getWatching', () => {
    it('takes the item and position being watched', () => {
        expect(getWatching(playback())).toEqual({ item: 'ep1', positionTicks: 12_345_000 });
    });
    it.each<[string, Partial<PlaybackLike>]>([
        [ 'nothing plays', { getCurrentPlayer: () => null } ],
        [ 'music plays', { isPlayingVideo: () => false } ],
        [ 'another device plays', { getCurrentPlayer: () => ({ isLocalPlayer: false }) } ],
        [ 'live TV plays', { currentItem: () => ({ Id: 'c', Type: 'TvChannel' }) } ]
    ])('is null when %s', (_name, over) => {
        expect(getWatching(playback(over))).toBeNull();
    });
});

describe('bringToGroup', () => {
    const watching = { item: 'AB-cd', positionTicks: 50 };

    it('queues it at its position in a group with nothing to watch', async () => {
        const { transport, posts } = fakeTransport({ content: [] });
        expect(await bringToGroup(transport, watching)).toBe(true);
        expect(posts).toEqual([ {
            path: 'SyncPlay/SetNewQueue',
            body: { PlayingQueue: [ 'AB-cd' ], PlayingItemPosition: 0, StartPositionTicks: 50 }
        } ]);
    });
    it('never changes what a group is already watching', async () => {
        const other = fakeTransport({ content: [ { ItemId: 'zz', IsPlaying: true } ] });
        expect(await bringToGroup(other.transport, watching)).toBe(false);
        const same = fakeTransport({ content: [ { ItemId: 'abcd', IsPlaying: true } ] });
        expect(await bringToGroup(same.transport, watching)).toBe(true);
        expect([ ...other.posts, ...same.posts ]).toEqual([]);
    });
});

describe('getOrCreateInvite', () => {
    const invite = (over: Partial<InviteInfo>): InviteInfo => ({
        Token: 't', GroupId: 'g', ExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), MaxUses: 10, Uses: 0, JoinPath: '', ...over
    });

    it('reuses an invite that still has room', async () => {
        const { transport, posts } = fakeTransport({ invites: [ invite({ Token: 'old' }) ] });
        expect((await getOrCreateInvite(transport, 'g')).Token).toBe('old');
        expect(posts).toEqual([]);
    });
    it('creates one when the others are used up or expired', async () => {
        const { transport } = fakeTransport({ invites: [
            invite({ Uses: 10 }), invite({ ExpiresAt: new Date(Date.now() - 1000).toISOString() })
        ] });
        expect((await getOrCreateInvite(transport, 'g')).Token).toBe('new');
    });
});
