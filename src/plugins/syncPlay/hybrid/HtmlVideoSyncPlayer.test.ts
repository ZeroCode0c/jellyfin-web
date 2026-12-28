import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HtmlVideoSyncPlayer, type VideoLike } from './HtmlVideoSyncPlayer';

/** Minimal fake of HTMLVideoElement with a controllable media timeline. */
class FakeVideo extends EventTarget {
    currentTimeValue = 0;
    duration = NaN;
    paused = true;
    ended = false;
    readyState = 4;
    seeking = false;
    playbackRate = 1;
    muted = false;
    /** When set, play() rejects with this error once. */
    playError: Error | null = null;
    autoSeeked = true;
    seeks: number[] = [];

    get currentTime() {
        return this.currentTimeValue;
    }

    set currentTime(t: number) {
        this.seeks.push(t);
        this.currentTimeValue = t;
        if (this.autoSeeked) {
            this.seeking = true;
            queueMicrotask(() => {
                this.seeking = false;
                this.fire('seeked');
            });
        }
    }

    play() {
        if (this.playError) {
            const err = this.playError;
            this.playError = null;
            return Promise.reject(err);
        }
        this.paused = false;
        this.fire('play');
        this.fire('playing');
        return Promise.resolve();
    }

    pause() {
        this.paused = true;
        this.fire('pause');
    }

    fire(type: string) {
        this.dispatchEvent(new Event(type));
    }
}

const asVideo = (v: FakeVideo) => v as unknown as VideoLike;

describe('HtmlVideoSyncPlayer', () => {
    let video: FakeVideo;
    let player: HtmlVideoSyncPlayer;

    beforeEach(() => {
        video = new FakeVideo();
        player = new HtmlVideoSyncPlayer(asVideo(video));
    });

    afterEach(() => {
        player.dispose();
        vi.useRealTimers();
    });

    it('reports capabilities for drift correction', () => {
        expect(player.capabilities).toEqual({ playbackRate: true, preciseSeek: true });
    });

    it('converts positions and durations to milliseconds', () => {
        video.currentTimeValue = 12.345;
        expect(player.getPositionMs()).toBeCloseTo(12345, 6);
        expect(player.getDurationMs()).toBeNull();
        video.duration = Infinity;
        expect(player.getDurationMs()).toBeNull();
        video.duration = 3600.5;
        expect(player.getDurationMs()).toBe(3600500);
    });

    it('tracks playing state through play/pause', async () => {
        expect(player.isPlaying()).toBe(false);
        await player.play();
        expect(player.isPlaying()).toBe(true);
        await player.pause();
        expect(player.isPlaying()).toBe(false);
        video.paused = false;
        video.ended = true;
        expect(player.isPlaying()).toBe(false);
    });

    it('tracks buffering from media events and ready state', async () => {
        await player.play();
        expect(player.isBuffering()).toBe(false);
        video.fire('waiting');
        expect(player.isBuffering()).toBe(true);
        video.fire('playing');
        expect(player.isBuffering()).toBe(false);

        // playing but starving without a waiting event
        video.readyState = 2;
        expect(player.isBuffering()).toBe(true);
        // paused with little data is not buffering
        video.paused = true;
        expect(player.isBuffering()).toBe(false);
        // a seek in progress is buffering
        video.seeking = true;
        expect(player.isBuffering()).toBe(true);
    });

    it('seeks in seconds and resolves on seeked', async () => {
        await player.seek(61_500);
        expect(video.seeks).toEqual([ 61.5 ]);
        expect(player.getPositionMs()).toBe(61_500);
    });

    it('clamps negative seek targets to zero', async () => {
        await player.seek(-250);
        expect(video.seeks).toEqual([ 0 ]);
    });

    it('resolves a seek after a timeout when seeked never fires', async () => {
        vi.useFakeTimers();
        video.autoSeeked = false;
        let resolved = false;
        const p = player.seek(1000).then(() => {
            resolved = true;
        });
        await vi.advanceTimersByTimeAsync(9_000);
        expect(resolved).toBe(false);
        await vi.advanceTimersByTimeAsync(1_500);
        await p;
        expect(resolved).toBe(true);
    });

    it('a seek does not resolve on an earlier seeked listener leak', async () => {
        await player.seek(1000);
        await player.seek(2000);
        expect(video.seeks).toEqual([ 1, 2 ]);
    });

    it('sets the playback rate and ignores invalid rates', () => {
        player.setPlaybackRate(1.05);
        expect(video.playbackRate).toBe(1.05);
        player.setPlaybackRate(NaN);
        expect(video.playbackRate).toBe(1);
        player.setPlaybackRate(0);
        expect(video.playbackRate).toBe(1);
        player.setPlaybackRate(0.95);
        expect(video.playbackRate).toBe(0.95);
    });

    it('subscribes and unsubscribes player events', () => {
        const cb = vi.fn();
        const off = player.on('timeupdate', cb);
        video.fire('timeupdate');
        off();
        video.fire('timeupdate');
        expect(cb).toHaveBeenCalledTimes(1);
    });

    it('retries muted when autoplay with sound is blocked', async () => {
        const muted = vi.fn();
        player.onMutedByAutoplay(muted);
        const blocked = new Error('blocked');
        blocked.name = 'NotAllowedError';
        video.playError = blocked;
        await player.play();
        expect(video.muted).toBe(true);
        expect(player.isPlaying()).toBe(true);
        expect(muted).toHaveBeenCalledWith(true);
    });

    it('propagates other play errors', async () => {
        const failure = new Error('decode');
        failure.name = 'NotSupportedError';
        video.playError = failure;
        await expect(player.play()).rejects.toBe(failure);
        expect(video.muted).toBe(false);
    });

    it('stops tracking events after dispose', async () => {
        await player.play();
        player.dispose();
        video.fire('waiting');
        expect(player.isBuffering()).toBe(false);
    });
});
