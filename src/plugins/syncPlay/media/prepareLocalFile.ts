import type { LocalFileReport, PreparedMedia, PreparedMode } from './types';

export type { PreparedMedia, PreparedMode } from './types';

/** `<video src="blob:…">` playback. Re-attachable; the blob URL lives until dispose(). */
class NativeMedia implements PreparedMedia {
    readonly mode: PreparedMode = 'native';
    private url: string | null = null;
    private video: HTMLVideoElement | null = null;
    private disposed = false;

    constructor(private readonly file: File, public durationMs: number | null) {}

    attach(video: HTMLVideoElement, startMs?: number): Promise<void> {
        if (this.disposed) return Promise.reject(new Error('PreparedMedia disposed'));
        if (!this.url) this.url = URL.createObjectURL(this.file);
        this.video = video;
        const url = this.url;
        return new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                video.removeEventListener('loadedmetadata', onLoaded);
                video.removeEventListener('error', onError);
            };
            const onLoaded = () => {
                cleanup();
                if (Number.isFinite(video.duration) && video.duration > 0) this.durationMs = Math.round(video.duration * 1000);
                if (startMs && startMs > 0) video.currentTime = startMs / 1000;
                resolve();
            };
            const onError = () => {
                cleanup();
                const code = video.error?.code;
                const suffix = code ? ' (media error ' + code + ')' : '';
                reject(new Error('The browser could not open this file' + suffix));
            };
            video.addEventListener('loadedmetadata', onLoaded);
            video.addEventListener('error', onError);
            video.src = url;
            video.load();
        });
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.video && this.url && this.video.src === this.url) {
            this.video.removeAttribute('src');
            this.video.load();
        }
        if (this.url) URL.revokeObjectURL(this.url);
        this.url = null;
        this.video = null;
    }
}

/**
 * Prepares a probed local file for playback.
 * - `native`: blob URL.
 * - `remux` / `remux-audio`: ffmpeg.wasm (lazy-loaded chunk + 31 MB wasm on first use) → fMP4 over MediaSource.
 * `attach(video, startMs?)` may be called again on the same instance (e.g. after the session restarts).
 */
export async function prepareLocalFile(file: File, report: LocalFileReport): Promise<PreparedMedia> {
    switch (report.playable) {
        case 'native':
            return new NativeMedia(file, report.durationMs);
        case 'remux':
        case 'remux-audio': {
            const { MseRemuxer } = await import(/* webpackChunkName: "syncplay-remux" */ './remux/MseRemuxer');
            return new MseRemuxer(file, report);
        }
        default:
            throw new Error(report.reason ?? 'This file cannot be played in this browser');
    }
}
