import type { MediaLoader, MediaSourceRequest } from '../shared/contracts';
import type { PreparedMedia } from './deps';
import { joinUrl } from './links';

const HAVE_METADATA = 1;
const METADATA_TIMEOUT_MS = 60_000;

export interface WebMediaLoaderOptions {
    video: HTMLVideoElement;
    /** Server base URL, e.g. `https://host/jellyfin`. */
    baseUrl: string;
    accessToken: string;
    /** Returns the prepared local file (web-media `prepareLocalFile`) or null when none was chosen. */
    getLocalMedia(playlistItemId: string): Promise<PreparedMedia | null>;
}

/** Direct-play URL of a library item (spec §8). */
export function buildStreamUrl(baseUrl: string, itemId: string, accessToken: string): string {
    return joinUrl(baseUrl, `Videos/${encodeURIComponent(itemId)}/stream?static=true&ApiKey=${encodeURIComponent(accessToken)}`);
}

function waitForMetadata(video: HTMLVideoElement): Promise<void> {
    if (video.readyState >= HAVE_METADATA) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            video.removeEventListener('loadedmetadata', onLoaded);
            video.removeEventListener('error', onError);
            clearTimeout(timer);
        };
        const onLoaded = () => {
            cleanup();
            resolve();
        };
        const onError = () => {
            cleanup();
            reject(new Error(`Media failed to load (${video.error?.message || video.error?.code || 'unknown error'})`));
        };
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error('Timed out loading media metadata'));
        }, METADATA_TIMEOUT_MS);
        video.addEventListener('loadedmetadata', onLoaded);
        video.addEventListener('error', onError);
    });
}

/**
 * MediaLoader for the hybrid web player: local files through web-media, `Stream` through the
 * server's static stream endpoint. `Transcode` is not implemented in the web UI yet and falls
 * back to the static stream.
 */
export class WebMediaLoader implements MediaLoader {
    private current: PreparedMedia | null = null;

    constructor(private readonly options: WebMediaLoaderOptions) {}

    async load(req: MediaSourceRequest, startPositionMs: number): Promise<void> {
        const { video } = this.options;
        video.pause();
        if (req.kind === 'Local') {
            const media = await this.options.getLocalMedia(req.playlistItemId);
            if (!media) throw new Error('No local file selected');
            this.current = media;
            // attach() positions the media itself (remux starts its first chunk there).
            await media.attach(video, startPositionMs);
            await waitForMetadata(video);
            return;
        } else {
            this.current = null;
            video.src = buildStreamUrl(this.options.baseUrl, req.itemId, this.options.accessToken);
            video.load();
        }
        await waitForMetadata(video);
        if (startPositionMs > 0) video.currentTime = startPositionMs / 1000;
    }

    async unload(): Promise<void> {
        const { video } = this.options;
        video.pause();
        // The prepared local media belongs to the page (the file stays selected); it disposes it.
        this.current = null;
        if (video.srcObject) video.srcObject = null;
        if (video.getAttribute('src') !== null) {
            video.removeAttribute('src');
            video.load();
        }
    }

    get currentMedia(): PreparedMedia | null {
        return this.current;
    }
}
