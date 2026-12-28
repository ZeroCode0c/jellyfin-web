/**
 * Adapter between the hybrid SyncPlay web UI and the shared core (web-core, `../shared`) and the
 * browser media helpers (web-media, `../media/**`). The UI only imports from this module.
 *
 * web-core is merged: the core API is re-exported from `../shared`.
 * web-media is not merged yet: everything marked `TEMP until web-media merge` is deleted and replaced by
 *
 *   export { probeLocalFile } from '../media/probe';
 *   export type { LocalFileReport } from '../media/probe';
 *   export { prepareLocalFile } from '../media/prepareLocalFile';
 *   export type { PreparedMedia } from '../media/prepareLocalFile';
 *   export { createAlignmentCapture } from '../media/alignmentCapture';
 */
import {
    FetchTransport,
    type FetchTransportOptions,
    HybridSyncSession,
    type HybridSessionOptions,
    type InviteDevice
} from '../shared';

export {
    FetchTransport,
    HybridSyncSession,
    HttpError,
    redeemInvite,
    parseInviteUrl,
    spqh1,
    type FetchTransportOptions
} from '../shared';

/** Device identity sent in the `Authorization: MediaBrowser ...` header. */
export type DeviceInfo = InviteDevice;

/** Result of `probeLocalFile` (spec §8). TEMP until web-media merge. */
export interface LocalFileReport {
    container: string | null;
    videoCodec: string | null;
    audioCodec: string | null;
    durationMs: number | null;
    playable: 'native' | 'remux' | 'remux-audio' | 'unsupported';
    reason?: string;
}

/** Result of `prepareLocalFile` (spec §8). TEMP until web-media merge. */
export interface PreparedMedia {
    attach(video: HTMLVideoElement): Promise<void>;
    durationMs: number | null;
    mode: LocalFileReport['playable'];
    dispose(): void;
}

/** TEMP until web-media merge: native-only probe based on the MIME type and a <video> element. */
export async function probeLocalFile(file: File): Promise<LocalFileReport> {
    const video = document.createElement('video');
    const mime = file.type || (/\.webm$/i.test(file.name) ? 'video/webm' : 'video/mp4');
    const native = video.canPlayType(mime) !== '';
    const durationMs = await new Promise<number | null>(resolve => {
        const url = URL.createObjectURL(file);
        const done = (value: number | null) => {
            URL.revokeObjectURL(url);
            video.removeAttribute('src');
            resolve(value);
        };
        video.preload = 'metadata';
        video.onloadedmetadata = () => done(Number.isFinite(video.duration) ? video.duration * 1000 : null);
        video.onerror = () => done(null);
        video.src = url;
    });
    const playable = native && durationMs !== null ? 'native' : 'unsupported';
    return {
        container: (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? '').toLowerCase() || null,
        videoCodec: null,
        audioCodec: null,
        durationMs,
        playable,
        reason: playable === 'unsupported' ? 'native playback failed (remux not available yet)' : undefined
    };
}

/** TEMP until web-media merge: blob URL only. */
export async function prepareLocalFile(file: File, report: LocalFileReport): Promise<PreparedMedia> {
    let url: string | null = null;
    return {
        durationMs: report.durationMs,
        mode: 'native',
        attach: async (video: HTMLVideoElement) => {
            if (!url) url = URL.createObjectURL(file);
            video.src = url;
        },
        dispose: () => {
            if (url) URL.revokeObjectURL(url);
            url = null;
        }
    };
}

/** TEMP until web-media merge: alignment capture unavailable. */
export const createAlignmentCapture: (
    file: File,
    video: HTMLVideoElement
) => (localStartMs: number, seconds: number) => Promise<number[] | null> = () => () => Promise.resolve(null);

/* ============================== end of TEMP fallbacks ============================== */

export function createTransport(options: FetchTransportOptions): FetchTransport {
    return new FetchTransport(options);
}

/** The transport used by the pages (FetchTransport has an explicit connect/close lifecycle). */
export type HostTransport = FetchTransport;

/** Opens the WebSocket; resolves once open and the own session id is known (or its lookup failed). */
export function connectTransport(transport: HostTransport): Promise<void> {
    return transport.connect();
}

export function closeTransport(transport: HostTransport): void {
    transport.close();
}

export function createSession(options: HybridSessionOptions): HybridSyncSession {
    return new HybridSyncSession(options);
}
