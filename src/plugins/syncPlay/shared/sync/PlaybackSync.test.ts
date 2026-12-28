// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';

import type { SendCommand, SendCommandType } from '../contracts';
import { FakePlayer, FakeTimers } from '../testing/fakes';
import type { TimeReference } from '../time/TimeSync';
import { resolveSettings, silentLogger, toIso } from '../util/env';
import { PlaybackSync } from './PlaybackSync';
import { SourceMapper } from './SourceMapper';

const OFFSET = 5000; // server clock is 5 s ahead of the local one

class FixedOffset implements TimeReference {
    isReady = true;
    constructor(public offset: number) {}
    localToServer(ms: number) {
        return ms + this.offset;
    }
    serverToLocal(ms: number) {
        return ms - this.offset;
    }
}

let timers: FakeTimers;
let player: FakePlayer;
let mapper: SourceMapper;
let sync: PlaybackSync;
let leader: boolean;
let tolerance: number;
let ready: number;
let stops: number;
let actions: string[];
let diffs: number[];

function serverNow() {
    return timers.now() + OFFSET;
}

function cmd(command: SendCommandType, whenServer: number, positionMs: number | null, item = 'item1'): SendCommand {
    return {
        GroupId: 'g', PlaylistItemId: item, When: toIso(whenServer), EmittedAt: toIso(serverNow()),
        PositionTicks: positionMs === null ? null : positionMs * 10000, Command: command
    };
}

beforeEach(() => {
    timers = new FakeTimers(1_000_000);
    player = new FakePlayer(timers);
    mapper = new SourceMapper();
    leader = false;
    tolerance = 0;
    ready = 0;
    stops = 0;
    actions = [];
    diffs = [];
    sync = new PlaybackSync({
        player,
        time: new FixedOffset(OFFSET),
        mapper,
        clock: timers,
        scheduler: timers,
        settings: resolveSettings(),
        logger: silentLogger,
        host: {
            getCurrentPlaylistItemId: () => 'item1',
            isLeader: () => leader,
            getToleranceMs: () => tolerance,
            isBuffering: () => false,
            reportReady: () => {
                ready++;
            },
            onStop: () => {
                stops++;
            },
            onDiff: d => diffs.push(d),
            onSyncAction: a => actions.push(a)
        }
    });
});

/** Starts group playback at content position `pos` and waits until sync correction is enabled. */
async function startPlaying(pos = 10000) {
    await sync.applyCommand(cmd('Unpause', serverNow() + 500, pos));
    await timers.advance(500 + 1500);
    expect(player.isPlaying()).toBe(true);
    expect(sync.syncEnabled).toBe(true);
}

describe('PlaybackSync scheduling', () => {
    it('schedules Unpause into the future using the server clock offset', async () => {
        player.setPosition(0);
        await sync.applyCommand(cmd('Unpause', serverNow() + 1000, 60000));
        // Far from the target position: seeks first, but does not play yet.
        expect(player.calls).toEqual(['seek:60000']);
        await timers.advance(999);
        expect(player.isPlaying()).toBe(false);
        await timers.advance(1);
        expect(player.isPlaying()).toBe(true);
        expect(player.getPositionMs()).toBe(60000);
        expect(sync.syncEnabled).toBe(false);
        await timers.advance(1500);
        expect(sync.syncEnabled).toBe(true);
    });

    it('does not seek before a future Unpause when already close', async () => {
        player.setPosition(60100);
        await sync.applyCommand(cmd('Unpause', serverNow() + 1000, 60000));
        expect(player.calls).toEqual([]);
    });

    it('plays immediately and seeks to the extrapolated position for a past Unpause', async () => {
        await sync.applyCommand(cmd('Unpause', serverNow() - 2000, 30000));
        await timers.advance(0);
        expect(player.calls).toEqual(['play', 'seek:32000']);
    });

    it('maps content positions to local positions', async () => {
        mapper.update({ SessionId: 's', PlaylistItemId: 'item1', Kind: 'Local', Status: 'Aligned', OffsetTicks: 3000 * 10000, Scale: 1 });
        await sync.applyCommand(cmd('Pause', serverNow(), 13000));
        await timers.advance(0);
        expect(player.calls).toEqual(['pause', 'seek:10000']);
    });

    it('uses 1/Scale as base playback rate', async () => {
        mapper.update({ SessionId: 's', PlaylistItemId: 'item1', Kind: 'Local', Status: 'Aligned', OffsetTicks: 0, Scale: 1.25 });
        sync.onMappingChanged();
        expect(player.rate).toBeCloseTo(0.8, 9);
        expect(sync.contentRate).toBeCloseTo(1, 9);
    });

    it('Seek pauses, seeks and reports Ready', async () => {
        await startPlaying();
        player.calls = [];
        await sync.applyCommand(cmd('Seek', serverNow() + 200, 90000));
        await timers.advance(200);
        expect(player.calls).toEqual(['pause', 'seek:90000']);
        expect(ready).toBe(1);
    });

    it('Stop pauses and notifies the host', async () => {
        await startPlaying();
        await sync.applyCommand(cmd('Stop', serverNow(), null));
        await timers.advance(0);
        expect(player.isPlaying()).toBe(false);
        expect(stops).toBe(1);
        expect(sync.lastCommand).toBeNull();
    });

    it('ignores a duplicate past Unpause while playing', async () => {
        const c = cmd('Unpause', serverNow() + 500, 10000);
        await sync.applyCommand(c);
        await timers.advance(600);
        player.calls = [];
        await sync.applyCommand(c);
        await timers.advance(0);
        expect(player.calls).toEqual([]);
    });
});

describe('PlaybackSync drift correction', () => {
    it('Sync only replaces the reference, then SpeedToSync corrects a small drift', async () => {
        await startPlaying(10000);
        player.calls = [];
        const scheduledBefore = timers.pending;
        // Reference is 200 ms ahead of us.
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() + 200));
        expect(player.calls).toEqual([]);
        expect(timers.pending).toBe(scheduledBefore);
        expect(sync.lastCommand!.command).toBe('Unpause');
        expect(sync.lastCommand!.fromSync).toBe(true);

        sync.syncPlaybackTime();
        expect(diffs[diffs.length - 1]).toBeCloseTo(200, 6);
        expect(player.calls).toEqual(['rate:1.200']);
        expect(actions).toEqual(['SpeedToSync (x1.20)']);
        await timers.advance(1000);
        expect(player.rate).toBe(1);
        expect(actions[actions.length - 1]).toBe('None');
        // Caught up: diff ≈ 0.
        sync.syncPlaybackTime();
        expect(Math.abs(diffs[diffs.length - 1])).toBeLessThan(1);
    });

    it('uses a slower speed when ahead of the reference', async () => {
        await startPlaying(10000);
        player.calls = [];
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() - 500));
        sync.syncPlaybackTime();
        // diff -500 → duration = 500/0.8 = 625 → speed 0.2
        expect(player.calls).toEqual(['rate:0.200']);
    });

    it('SkipToSync for large drifts', async () => {
        await startPlaying(10000);
        player.calls = [];
        const target = player.getPositionMs() + 5000;
        await sync.applyCommand(cmd('Sync', serverNow(), target));
        sync.syncPlaybackTime();
        expect(player.calls).toEqual([`seek:${target}`]);
        expect(actions).toEqual(['SkipToSync (1)']);
    });

    it('without playbackRate skips only beyond max(minDelaySkipToSync, tolerance)', async () => {
        player.capabilities = { playbackRate: false, preciseSeek: false };
        tolerance = 800;
        await startPlaying(10000);
        player.calls = [];
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() + 600));
        sync.syncPlaybackTime();
        expect(player.calls).toEqual([]);

        await timers.advance(1500);
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() + 900));
        sync.syncPlaybackTime();
        expect(player.calls.length).toBe(1);
        expect(player.calls[0]).toMatch(/^seek:/);
    });

    it('throttles corrections to one per maxDelaySpeedToSync/2', async () => {
        await startPlaying(10000);
        player.calls = [];
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() + 5000));
        sync.syncPlaybackTime();
        sync.syncPlaybackTime();
        expect(player.calls.length).toBe(1);
    });

    it('the leader does not drift-correct', async () => {
        await startPlaying(10000);
        leader = true;
        sync.setLeader(true);
        player.calls = [];
        await sync.applyCommand(cmd('Sync', serverNow(), player.getPositionMs() + 5000));
        sync.syncPlaybackTime();
        expect(player.calls).toEqual([]);
        expect(diffs[diffs.length - 1]).toBe(0);
        // ...but still obeys Pause.
        await sync.applyCommand(cmd('Pause', serverNow(), 20000));
        await timers.advance(0);
        expect(player.isPlaying()).toBe(false);
    });

    it('does not correct while paused or for another playlist item', async () => {
        await startPlaying(10000);
        await sync.applyCommand(cmd('Sync', serverNow(), 99999, 'other'));
        player.calls = [];
        sync.syncPlaybackTime();
        expect(player.calls).toEqual([]);
    });
});
