import type { PlayerEvent, SyncPlayer } from '../shared/contracts';

/** The subset of HTMLVideoElement used by the player (lets tests pass a fake element). */
export type VideoLike = Pick<HTMLVideoElement,
    'currentTime' | 'duration' | 'paused' | 'ended' | 'readyState' | 'seeking' | 'playbackRate' | 'muted'
    | 'play' | 'pause' | 'addEventListener' | 'removeEventListener'>;

const HAVE_FUTURE_DATA = 3;
const SEEK_TIMEOUT_MS = 10_000;

/**
 * SyncPlayer over a plain `<video>` element (positions in ms of the local file).
 * The page uses its own controls, so every call here is programmatic; user intents are sent
 * to the group by the UI and come back as commands.
 */
export class HtmlVideoSyncPlayer implements SyncPlayer {
    readonly capabilities = { playbackRate: true, preciseSeek: true };

    private buffering = false;
    private readonly cleanup: Array<() => void> = [];
    private readonly mutedListeners: Array<(muted: boolean) => void> = [];

    constructor(private readonly video: VideoLike) {
        const notBuffering = () => {
            this.buffering = false;
        };
        this.listen('waiting', () => {
            this.buffering = true;
        });
        this.listen('playing', notBuffering);
        this.listen('canplay', notBuffering);
        this.listen('seeked', () => {
            if (video.readyState >= HAVE_FUTURE_DATA) this.buffering = false;
        });
        this.listen('emptied', notBuffering);
    }

    private listen(type: string, cb: () => void) {
        this.video.addEventListener(type, cb);
        this.cleanup.push(() => this.video.removeEventListener(type, cb));
    }

    getPositionMs(): number {
        return (this.video.currentTime || 0) * 1000;
    }

    getDurationMs(): number | null {
        const d = this.video.duration;
        return typeof d === 'number' && isFinite(d) && d > 0 ? d * 1000 : null;
    }

    isPlaying(): boolean {
        return !this.video.paused && !this.video.ended;
    }

    isBuffering(): boolean {
        if (this.video.seeking) return true;
        return this.buffering || (!this.video.paused && this.video.readyState < HAVE_FUTURE_DATA);
    }

    /**
     * Starts playback. When the browser blocks autoplay with sound, retries muted and notifies
     * `onMutedByAutoplay` listeners so the UI can offer an unmute button.
     */
    async play(): Promise<void> {
        try {
            await this.video.play();
        } catch (err) {
            if (err && (err as { name?: string }).name === 'NotAllowedError' && !this.video.muted) {
                this.video.muted = true;
                this.mutedListeners.slice().forEach(cb => {
                    cb(true);
                });
                await this.video.play();
                return;
            }
            throw err;
        }
    }

    async pause(): Promise<void> {
        this.video.pause();
    }

    /** Seeks and resolves once the element reports `seeked` (or after a timeout). */
    seek(positionMs: number): Promise<void> {
        const target = Math.max(0, positionMs / 1000);
        return new Promise<void>(resolve => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const done = () => {
                this.video.removeEventListener('seeked', done);
                if (timer !== null) clearTimeout(timer);
                resolve();
            };
            this.video.addEventListener('seeked', done);
            timer = setTimeout(done, SEEK_TIMEOUT_MS);
            this.video.currentTime = target;
        });
    }

    setPlaybackRate(rate: number): void {
        const r = isFinite(rate) && rate > 0 ? rate : 1;
        if (this.video.playbackRate !== r) this.video.playbackRate = r;
    }

    on(event: PlayerEvent, cb: () => void): () => void {
        this.video.addEventListener(event, cb);
        return () => this.video.removeEventListener(event, cb);
    }

    /** UI hook: called with `true` when playback had to be muted to satisfy autoplay rules. */
    onMutedByAutoplay(cb: (muted: boolean) => void): () => void {
        this.mutedListeners.push(cb);
        return () => {
            const i = this.mutedListeners.indexOf(cb);
            if (i >= 0) this.mutedListeners.splice(i, 1);
        };
    }

    dispose(): void {
        this.cleanup.splice(0).forEach(fn => {
            fn();
        });
        this.mutedListeners.length = 0;
    }
}
