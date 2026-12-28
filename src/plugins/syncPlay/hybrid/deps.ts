/**
 * Adapter between the hybrid SyncPlay web UI and the shared core (web-core, `../shared`) and the
 * browser media helpers (web-media, `../media/**`). The UI only imports from this module.
 *
 * web-core is merged: the core API is re-exported from `../shared`.
 * Local media (probe, remux, alignment capture) comes from web-media (`../media`).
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

export { probeLocalFile, prepareLocalFile, createAlignmentCapture, REMUX_ERROR_EVENT } from '../media';
export type { LocalFileReport, PreparedMedia } from '../media';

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
