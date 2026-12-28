// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';

import type {
    ContentDescriptor, GroupUpdateType, HybridGroupState, LeaderHeartbeat, MemberSourceStatus, PlayQueueUpdate,
    SendCommandType, SourceDeclaration
} from './contracts';
import { HybridSyncSession } from './HybridSyncSession';
import { FakeMediaLoader, FakePlayer, FakeTimers, FakeTransport } from './testing/fakes';
import { silentLogger, toIso } from './util/env';

const OFFSET = 2000;

let timers: FakeTimers;
let transport: FakeTransport;
let player: FakePlayer;
let loader: FakeMediaLoader;
let session: HybridSyncSession;
let captures: Array<[number, number]>;
let captureResult: number[] | null;
let resolved: ContentDescriptor[];

function features(n: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((i % 7) / 10);
    return out;
}

const content = (playlistItemId: string, itemId: string): ContentDescriptor => ({
    PlaylistItemId: playlistItemId, ItemId: itemId, Name: itemId, RunTimeTicks: 36_000_000_000, IsPlaying: false
});

function serverNow() {
    return timers.now() + OFFSET;
}

function update(type: GroupUpdateType, data: unknown) {
    transport.emit({ MessageType: 'SyncPlayGroupUpdate', Data: { GroupId: 'g1', Type: type, Data: data } });
}

function command(c: SendCommandType, whenServer: number, positionMs: number | null, item = 'p1') {
    transport.emit({
        MessageType: 'SyncPlayCommand',
        Data: {
            GroupId: 'g1', PlaylistItemId: item, When: toIso(whenServer), EmittedAt: toIso(serverNow()),
            PositionTicks: positionMs === null ? null : positionMs * 10000, Command: c
        }
    });
}

let queueSeq = 0;
function queue(reason: string, index: number, isPlaying = false, startMs = 0): PlayQueueUpdate {
    queueSeq++;
    return {
        Reason: reason, LastUpdate: toIso(serverNow() - 1000 + queueSeq), PlayingItemIndex: index,
        StartPositionTicks: startMs * 10000, IsPlaying: isPlaying, ShuffleMode: 'Sorted', RepeatMode: 'RepeatNone',
        Playlist: [{ ItemId: 'i1', PlaylistItemId: 'p1' }, { ItemId: 'i2', PlaylistItemId: 'p2' }]
    };
}

function state(leaderSession: string, groupState: 'Playing' | 'Paused' | 'Waiting', source?: MemberSourceStatus, tolerance = 150): HybridGroupState {
    return {
        GroupId: 'g1', Mode: 'Hybrid', State: groupState,
        Leader: { SessionId: leaderSession, UserName: 'x', Epoch: 7, Score: 90, Reason: 'initial' },
        Members: [{
            SessionId: 'self', UserName: 'me', IsGuest: true, IsLeader: leaderSession === 'self', Score: 90,
            IsBuffering: false, ToleranceMs: tolerance, Source: source || null
        }]
    };
}

function sourceStatus(status: MemberSourceStatus['Status'], offsetMs = 0, item = 'p1'): MemberSourceStatus {
    return { SessionId: 'self', PlaylistItemId: item, Kind: 'Local', Status: status, OffsetTicks: offsetMs * 10000, Scale: 1 };
}

beforeEach(() => {
    queueSeq = 0;
    timers = new FakeTimers(1_000_000);
    transport = new FakeTransport(timers);
    transport.serverOffsetMs = OFFSET;
    transport.getResponses['SyncPlay/Hybrid/Content'] = [content('p1', 'i1'), content('p2', 'i2')];
    player = new FakePlayer(timers);
    loader = new FakeMediaLoader(player);
    captures = [];
    captureResult = features(1200);
    resolved = [];
    session = new HybridSyncSession({
        transport,
        player,
        mediaLoader: loader,
        clientKind: 'Mpv',
        resolveSource: (c): Promise<SourceDeclaration> => {
            resolved.push(c);
            return Promise.resolve({ PlaylistItemId: c.PlaylistItemId, Kind: 'Local', QuickHash: 'abcd', FileSizeBytes: 42 });
        },
        captureAlignment: (start, seconds) => {
            captures.push([start, seconds]);
            return Promise.resolve(captureResult);
        },
        clock: timers,
        scheduler: timers,
        logger: silentLogger,
        onBattery: () => false
    });
});

async function joined() {
    await session.start();
    await timers.advance(0); // first time sync
    update('GroupJoined', { GroupId: 'g1', GroupName: 'G', State: 'Paused', Participants: [], LastUpdatedAt: toIso(serverNow() - 5000), Mode: 'Hybrid' });
    await timers.advance(0);
}

async function playingItem(asLeader: boolean, status?: MemberSourceStatus) {
    await joined();
    update('HybridState', state(asLeader ? 'self' : 'other', 'Paused', status));
    update('PlayQueue', queue('NewPlaylist', 0));
    await timers.advance(0);
    if (status) update('SourceStatus', status);
    transport.clear();
    command('Unpause', serverNow() + 300, 0);
    update('StateUpdate', { State: 'Playing', Reason: 'Unpause' });
    await timers.advance(300);
    expect(player.isPlaying()).toBe(true);
}

describe('HybridSyncSession: time sync and metrics', () => {
    it('posts Ping after each time sync and Metrics periodically', async () => {
        await joined();
        await timers.advance(1000);
        const pings = transport.posts('SyncPlay/Ping');
        expect(pings.length).toBeGreaterThanOrEqual(1);
        expect(pings[0].body).toEqual({ Ping: 10 });
        await timers.advance(5000);
        const metrics = transport.posts('SyncPlay/Hybrid/Metrics');
        expect(metrics.length).toBeGreaterThanOrEqual(1);
        expect(metrics[metrics.length - 1].body).toMatchObject({
            RttMs: 20, JitterMs: 0, BufferingEvents: 0, SupportsPlaybackRate: true, PreciseSeek: true,
            ClientKind: 'Mpv', OnBattery: false
        });
        expect(session.stats.offsetMs).toBe(OFFSET);
    });

    it('does not post Ping/Metrics before joining a group', async () => {
        await session.start();
        await timers.advance(6000);
        expect(transport.posts('SyncPlay/Ping')).toEqual([]);
        expect(transport.posts('SyncPlay/Hybrid/Metrics')).toEqual([]);
    });
});

describe('HybridSyncSession: queue and source flow', () => {
    it('resolves, declares, loads and reports Ready on a new playlist, and again on item change', async () => {
        await joined();
        transport.clear();
        update('PlayQueue', queue('NewPlaylist', 0, false, 15000));
        await timers.advance(0);

        expect(transport.requests.map(r => `${r.method} ${r.path}`)).toEqual([
            'GET SyncPlay/Hybrid/Content',
            'POST SyncPlay/Hybrid/Source',
            'POST SyncPlay/Ready'
        ]);
        expect(resolved[0].ItemId).toBe('i1');
        expect(transport.posts('SyncPlay/Hybrid/Source')[0].body).toEqual({ PlaylistItemId: 'p1', Kind: 'Local', QuickHash: 'abcd', FileSizeBytes: 42 });
        expect(loader.loads).toEqual([{ req: { kind: 'Local', playlistItemId: 'p1' }, startPositionMs: 15000 }]);
        expect(transport.posts('SyncPlay/Ready')[0].body).toMatchObject({ PlaylistItemId: 'p1', PositionTicks: 150000000, IsPlaying: false });
        expect(session.currentPlaylistItemId).toBe('p1');

        transport.clear();
        update('PlayQueue', queue('NextItem', 1));
        await timers.advance(0);
        expect(loader.loads[1].req).toEqual({ kind: 'Local', playlistItemId: 'p2' });
        expect(transport.posts('SyncPlay/Hybrid/Source')[0].body).toMatchObject({ PlaylistItemId: 'p2' });
        expect(transport.posts('SyncPlay/Ready')[0].body).toMatchObject({ PlaylistItemId: 'p2' });
    });

    it('ignores old play queue updates and does not reload for Queue reasons', async () => {
        await joined();
        const q1 = queue('NewPlaylist', 0);
        update('PlayQueue', q1);
        await timers.advance(0);
        update('PlayQueue', { ...q1, Reason: 'NextItem', PlayingItemIndex: 1 });
        update('PlayQueue', queue('Queue', 0));
        await timers.advance(0);
        expect(loader.loads.length).toBe(1);
    });

    it('extrapolates the start position of a playing queue', async () => {
        await joined();
        update('PlayQueue', queue('NewPlaylist', 0, true, 60000));
        await timers.advance(0);
        // LastUpdate was ~1 s before now.
        expect(loader.loads[0].startPositionMs).toBeGreaterThan(60990);
        expect(loader.loads[0].startPositionMs).toBeLessThan(61010);
    });

    it('applies a command received while loading once loaded', async () => {
        await joined();
        let release: () => void = () => undefined;
        loader.load = (req, start) => {
            loader.loads.push({ req, startPositionMs: start });
            return new Promise<void>(r => {
                release = r;
            });
        };
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        command('Unpause', serverNow() - 1000, 5000);
        await timers.advance(0);
        expect(player.isPlaying()).toBe(false);
        release();
        await timers.advance(0);
        expect(player.isPlaying()).toBe(true);
        expect(Math.round(player.getPositionMs())).toBe(6000);
    });

    it('streams for Stream declarations and unloads on Stop', async () => {
        session = new HybridSyncSession({
            transport, player, mediaLoader: loader, clientKind: 'Browser',
            resolveSource: c => Promise.resolve({ PlaylistItemId: c.PlaylistItemId, Kind: 'Stream' }),
            clock: timers, scheduler: timers, logger: silentLogger
        });
        await joined();
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        expect(loader.loads[0].req).toEqual({ kind: 'Stream', playlistItemId: 'p1', itemId: 'i1' });
        command('Stop', serverNow(), null);
        await timers.advance(0);
        expect(loader.unloads).toBe(1);
        expect(session.currentPlaylistItemId).toBeNull();
    });

    it('updates the mapping from SourceStatus and re-seeks while paused', async () => {
        await joined();
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        command('Pause', serverNow(), 20000);
        await timers.advance(0);
        expect(player.getPositionMs()).toBe(20000);
        const sources: MemberSourceStatus[] = [];
        session.on('source', s => sources.push(s));
        update('SourceStatus', sourceStatus('Aligned', 1500));
        await timers.advance(0);
        expect(sources.length).toBe(1);
        expect(player.getPositionMs()).toBe(18500);
        expect(session.contentPositionMs).toBe(20000);
        // Status for someone else is ignored.
        update('SourceStatus', { ...sourceStatus('Aligned', 9000), SessionId: 'other' });
        expect(sources.length).toBe(1);
    });

    it('bootstraps from Hybrid/State and the playing content when started inside a group', async () => {
        transport.getResponses['SyncPlay/Hybrid/State'] = state('other', 'Playing');
        transport.getResponses['SyncPlay/Hybrid/Content'] = [content('p1', 'i1'), { ...content('p2', 'i2'), IsPlaying: true }];
        await session.start();
        await timers.advance(0);
        expect(session.isJoined).toBe(true);
        expect(loader.loads[0].req).toEqual({ kind: 'Local', playlistItemId: 'p2' });
        expect(transport.posts('SyncPlay/Ready').length).toBe(1);
    });
});

describe('HybridSyncSession: leader', () => {
    it('sends content-mapped heartbeats while leading a playing group', async () => {
        await playingItem(true, sourceStatus('NeedsAlignment', 2000));
        expect(session.isLeader).toBe(true);
        const hbs = () => transport.posts('SyncPlay/Hybrid/Heartbeat').map(r => r.body as LeaderHeartbeat);
        const initial = hbs().length;
        expect(initial).toBeGreaterThanOrEqual(1);
        await timers.advance(3000);
        expect(hbs().length).toBeGreaterThanOrEqual(initial + 3);
        session.leaderRole.sendHeartbeat();
        const last = hbs()[hbs().length - 1];
        expect(last).toMatchObject({ Epoch: 7, PlaylistItemId: 'p1', IsPlaying: true, PlaybackRate: 1 });
        expect(last.PositionTicks).toBe(Math.round((player.getPositionMs() + 2000) * 10000));
        expect(Date.parse(last.When)).toBe(serverNow());

        // Immediately on pause.
        const before = hbs().length;
        void player.pause();
        expect(hbs().length).toBe(before + 1);
        expect(hbs()[before].IsPlaying).toBe(false);

        // Stops when the group is paused.
        update('StateUpdate', { State: 'Paused', Reason: 'Pause' });
        const paused = hbs().length;
        await timers.advance(5000);
        expect(hbs().length).toBe(paused);
    });

    it('stops heartbeats when leadership moves and starts drift correction', async () => {
        await playingItem(true);
        update('LeaderChanged', { SessionId: 'other', UserName: 'o', Epoch: 8, Score: 99, Reason: 'better-candidate' });
        expect(session.isLeader).toBe(false);
        const count = transport.posts('SyncPlay/Hybrid/Heartbeat').length;
        await timers.advance(3000);
        expect(transport.posts('SyncPlay/Hybrid/Heartbeat').length).toBe(count);
        // Followers get Sync commands and correct drift.
        player.calls = [];
        command('Sync', serverNow(), player.getPositionMs() + 5000);
        player.fire('timeupdate');
        expect(player.calls.some(c => c.startsWith('seek:'))).toBe(true);
    });

    it('the leader requests the next item on ended, a follower only after a grace period', async () => {
        await playingItem(false);
        player.fire('ended');
        expect(transport.posts('SyncPlay/NextItem')).toEqual([]);
        await timers.advance(3000);
        expect(transport.posts('SyncPlay/NextItem')[0].body).toEqual({ PlaylistItemId: 'p1' });
    });
});

describe('HybridSyncSession: buffering', () => {
    it('reports Buffering after the threshold and Ready when playing again', async () => {
        await playingItem(false);
        player.startBuffering();
        await timers.advance(999);
        expect(transport.posts('SyncPlay/Buffering')).toEqual([]);
        await timers.advance(1);
        const buffering = transport.posts('SyncPlay/Buffering');
        expect(buffering.length).toBe(1);
        expect(buffering[0].body).toMatchObject({ PlaylistItemId: 'p1', IsPlaying: true });
        player.stopBuffering();
        expect(transport.posts('SyncPlay/Ready').length).toBe(1);
        await timers.advance(5000);
        const metrics = transport.posts('SyncPlay/Hybrid/Metrics');
        expect((metrics[metrics.length - 1].body as { BufferingEvents: number }).BufferingEvents).toBe(1);
    });

    it('ignores short stalls', async () => {
        await playingItem(false);
        player.startBuffering();
        await timers.advance(500);
        player.stopBuffering();
        await timers.advance(2000);
        expect(transport.posts('SyncPlay/Buffering')).toEqual([]);
        expect(transport.posts('SyncPlay/Ready')).toEqual([]);
    });

    it('a follower Ready → server Unpause makes it seek and resume', async () => {
        await playingItem(false);
        player.startBuffering();
        await timers.advance(1000);
        player.stopBuffering();
        void player.pause();
        player.calls = [];
        command('Unpause', serverNow() + 100, 40000);
        await timers.advance(100);
        expect(player.calls).toEqual(['seek:40000', 'play']);
    });
});

describe('HybridSyncSession: alignment', () => {
    it('captures after 10 s of playback and retries up to 3 times, 60 s apart', async () => {
        await playingItem(false, sourceStatus('NeedsAlignment', 0));
        await timers.advance(9000);
        expect(captures).toEqual([]);
        await timers.advance(2000);
        expect(captures.length).toBe(1);
        expect(captures[0][1]).toBe(30);
        const sample = transport.posts('SyncPlay/Hybrid/Alignment')[0].body as { LocalStartTicks: number; Features: number[]; Algorithm: string };
        expect(sample).toMatchObject({ PlaylistItemId: 'p1', Algorithm: 'SPFP1', FrameRate: 40, Features: features(1200) });
        expect(sample.LocalStartTicks).toBe(Math.round(captures[0][0] * 10000));

        await timers.advance(58000);
        expect(captures.length).toBe(1);
        await timers.advance(3000);
        expect(captures.length).toBe(2);
        await timers.advance(61000);
        expect(captures.length).toBe(3);
        await timers.advance(300000);
        expect(captures.length).toBe(3);
        expect(transport.posts('SyncPlay/Hybrid/Alignment').length).toBe(3);
    });

    it('stops retrying once aligned, then refreshes every 10 min of playback', async () => {
        await playingItem(false, sourceStatus('NeedsAlignment', 0));
        await timers.advance(11000);
        expect(captures.length).toBe(1);
        update('SourceStatus', { ...sourceStatus('Aligned', 1200), Confidence: 0.9 });
        await timers.advance(200000);
        expect(captures.length).toBe(1);
        expect(session.mapper.offsetMs).toBe(1200);
        // 10 min of playback since the last sample (≈ 211 s already played since it).
        await timers.advance(380000);
        expect(captures.length).toBe(1);
        // Paused time does not count.
        void player.pause();
        await timers.advance(600000);
        expect(captures.length).toBe(1);
        void player.play();
        await timers.advance(25000);
        expect(captures.length).toBe(2);
        expect(transport.posts('SyncPlay/Hybrid/Alignment').length).toBe(2);
        await timers.advance(500000);
        expect(captures.length).toBe(2);
    });

    it('keeps the server mapping (manual offset) when the server still answers NeedsAlignment', async () => {
        await playingItem(false, sourceStatus('NeedsAlignment', -700));
        await timers.advance(11000);
        expect(captures.length).toBe(1);
        update('SourceStatus', sourceStatus('NeedsAlignment', -700));
        expect(session.mapper.offsetMs).toBe(-700);
        expect(session.contentPositionMs).toBeCloseTo(player.getPositionMs() - 700, 6);
    });

    it('truncates long feature arrays, pads slightly short ones and drops very short ones', async () => {
        captureResult = features(1300);
        await playingItem(false, sourceStatus('NeedsAlignment', 0));
        await timers.advance(11000);
        const sent = () => transport.posts('SyncPlay/Hybrid/Alignment').map(r => (r.body as { Features: number[] }).Features);
        expect(sent()[0]).toEqual(features(1200));
        captureResult = features(700);
        await timers.advance(61000);
        expect(sent()[1].length).toBe(1200);
        expect(sent()[1].slice(0, 700)).toEqual(features(700));
        expect(sent()[1][1199]).toBe(0);
        captureResult = features(100);
        await timers.advance(61000);
        expect(captures.length).toBe(3);
        expect(sent().length).toBe(2);
    });

    it('does not count paused time and does not run for exact matches', async () => {
        await playingItem(false, sourceStatus('ExactMatch', 0));
        await timers.advance(30000);
        expect(captures).toEqual([]);
    });
});

describe('HybridSyncSession: commands and requests', () => {
    it('queues commands until the first time sync', async () => {
        transport.timeSample = () => new Promise(() => undefined); // never answers
        await session.start();
        update('GroupJoined', { GroupId: 'g1', GroupName: 'G', State: 'Paused', Participants: [], LastUpdatedAt: toIso(0), Mode: 'Hybrid' });
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        command('Pause', serverNow(), 3000);
        await timers.advance(0);
        expect(session.playback.lastCommand).toBeNull();
        session.timeSync.addSample({ requestSent: new Date(timers.now()), requestReceived: new Date(serverNow()), responseSent: new Date(serverNow()), responseReceived: new Date(timers.now()) });
        await timers.advance(0);
        expect(session.playback.lastCommand!.command).toBe('Pause');
        expect(player.getPositionMs()).toBe(3000);
    });

    it('maps requests to the SyncPlay endpoints', async () => {
        await joined();
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        transport.clear();
        await session.requestPause();
        await session.requestUnpause();
        await session.requestSeek(1234.5);
        await session.requestNext();
        await session.requestPrevious();
        await session.setManualOffsetMs(-100);
        await session.joinGroup('g2');
        await session.leaveGroup();
        expect(transport.requests.map(r => [r.path, r.body])).toEqual([
            ['SyncPlay/Pause', undefined],
            ['SyncPlay/Unpause', undefined],
            ['SyncPlay/Seek', { PositionTicks: 12345000 }],
            ['SyncPlay/NextItem', { PlaylistItemId: 'p1' }],
            ['SyncPlay/PreviousItem', { PlaylistItemId: 'p1' }],
            ['SyncPlay/Hybrid/ManualOffset', { OffsetTicks: -1000000 }],
            ['SyncPlay/Join', { GroupId: 'g2' }],
            ['SyncPlay/Leave', undefined]
        ]);
    });

    it('emits typed events and cleans up on stop', async () => {
        const leaders: string[] = [];
        const states: string[] = [];
        session.on('leader', l => leaders.push(l.SessionId));
        session.on('state', s => states.push(s.State));
        await joined();
        update('HybridState', state('other', 'Paused'));
        update('LeaderChanged', { SessionId: 'self', UserName: 'me', Epoch: 8, Score: 1, Reason: 'left' });
        expect(leaders).toEqual(['other', 'self']);
        expect(states).toEqual(['Paused']);
        expect(session.state!.GroupId).toBe('g1');
        await session.stop();
        update('LeaderChanged', { SessionId: 'other', UserName: 'o', Epoch: 9, Score: 1, Reason: 'left' });
        expect(leaders.length).toBe(2);
        expect(timers.pending).toBe(0);
    });

    it('is safe to start before joining and emits every group update (UserJoined/UserLeft)', async () => {
        const updates: Array<[string, unknown]> = [];
        session.on('groupUpdate', u => updates.push([u.Type, u.Data]));
        await session.start();
        await timers.advance(0);
        expect(session.isJoined).toBe(false);
        update('UserJoined', 'Ana');
        update('UserLeft', 'Ana');
        expect(updates).toEqual([['UserJoined', 'Ana'], ['UserLeft', 'Ana']]);
    });

    it('resets on GroupLeft', async () => {
        await joined();
        update('PlayQueue', queue('NewPlaylist', 0));
        await timers.advance(0);
        update('GroupLeft', 'g1');
        await timers.advance(0);
        expect(session.isJoined).toBe(false);
        expect(loader.unloads).toBe(1);
    });
});
