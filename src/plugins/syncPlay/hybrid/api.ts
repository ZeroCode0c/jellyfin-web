/** Small typed wrappers over the Transport for the hybrid pages. */
import type { ContentDescriptor, GroupInfoDto, HybridGroupState, IdentifyCandidate, IdentifyRequest, InviteInfo, Transport } from '../shared/contracts';
import type { DeviceInfo } from './deps';
import { joinUrl } from './links';

export interface LibraryItem {
    Id: string;
    Name: string;
    Type?: string;
    SeriesName?: string;
    ProductionYear?: number;
    IndexNumber?: number;
    ParentIndexNumber?: number;
}

export const hybridApi = {
    listGroups: (t: Transport) => t.get<GroupInfoDto[]>('SyncPlay/List'),
    createGroup: (t: Transport, groupName: string) =>
        t.post<GroupInfoDto>('SyncPlay/New', { GroupName: groupName, Mode: 'Hybrid' }),
    joinGroup: (t: Transport, groupId: string) => t.post<void>('SyncPlay/Join', { GroupId: groupId }),
    leaveGroup: (t: Transport) => t.post<void>('SyncPlay/Leave'),
    getState: (t: Transport) => t.get<HybridGroupState>('SyncPlay/Hybrid/State'),
    getContent: (t: Transport) => t.get<ContentDescriptor[]>('SyncPlay/Hybrid/Content'),
    createInvite: (t: Transport, groupId: string) =>
        t.post<InviteInfo>('SyncPlay/Invites', { GroupId: groupId, ExpiresInMinutes: 240, MaxUses: 10 }),
    identify: (t: Transport, request: IdentifyRequest) => t.post<IdentifyCandidate[]>('SyncPlay/Hybrid/Identify', request),
    setQueue: (t: Transport, itemIds: string[]) =>
        t.post<void>('SyncPlay/SetNewQueue', { PlayingQueue: itemIds, PlayingItemPosition: 0, StartPositionTicks: 0 }),
    logout: (t: Transport) => t.post<void>('Sessions/Logout'),
    searchItems: async (t: Transport, userId: string, term: string) => {
        const query = [
            `userId=${encodeURIComponent(userId)}`,
            `searchTerm=${encodeURIComponent(term)}`,
            'IncludeItemTypes=Movie,Episode,Video,MusicVideo',
            'Recursive=true',
            'Limit=20',
            'Fields=ProductionYear'
        ].join('&');
        const res = await t.get<{ Items?: LibraryItem[] }>(`Items?${query}`);
        return res?.Items ?? [];
    }
};

export function libraryItemLabel(item: LibraryItem): string {
    if (item.Type === 'Episode' && item.SeriesName) {
        const pad = (n?: number) => {
            if (n === undefined) return '??';
            return n < 10 ? `0${n}` : String(n);
        };
        return `${item.SeriesName} – S${pad(item.ParentIndexNumber)}E${pad(item.IndexNumber)} – ${item.Name}`;
    }
    return item.ProductionYear ? `${item.Name} (${item.ProductionYear})` : item.Name;
}

/** `Authorization` header value for requests outside the shared transport (the device token). */
export function authorizationHeader(device: DeviceInfo, token?: string): string {
    // Same encoding as the shared FetchTransport (buildAuthHeader): the server decodes every value
    // once, and the session is keyed by the decoded client name, so both must send it alike.
    const e = (v: string) => encodeURIComponent(v.replace(/"/g, ''));
    let header = `MediaBrowser Client="${e(device.client)}", Device="${e(device.deviceName)}", DeviceId="${e(device.deviceId)}", Version="${e(device.version)}"`;
    if (token) header += `, Token="${e(token)}"`;
    return header;
}

const randomId = () => {
    const bytes = new Uint8Array(16);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(bytes);
    } else {
        // not security relevant: only distinguishes guest devices
        // eslint-disable-next-line sonarjs/pseudo-random
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let s = '';
    bytes.forEach(b => {
        s += (b < 16 ? '0' : '') + b.toString(16);
    });
    return s;
};

/**
 * Obtains a token bound to the caller's dedicated hybrid device (`<deviceId>-hybrid`).
 * Jellyfin binds a WebSocket to the device of its token, so the hybrid page needs its own token
 * to get a session separate from the main app (whose classic SyncPlay manager must not see
 * hybrid group traffic).
 */
export async function fetchHybridDeviceToken(baseUrl: string, device: DeviceInfo, appToken: string): Promise<{ AccessToken: string; DeviceId: string }> {
    const res = await fetch(joinUrl(baseUrl, 'SyncPlay/Hybrid/DeviceToken'), {
        method: 'POST',
        headers: { Authorization: authorizationHeader(device, appToken), 'Content-Type': 'application/json' },
        body: '{}'
    });
    if (!res.ok) throw new Error(`SyncPlay/Hybrid/DeviceToken: HTTP ${res.status}`);
    return res.json() as Promise<{ AccessToken: string; DeviceId: string }>;
}

/**
 * Device id of the hybrid player for a logged-in user. It differs from the main app's device id
 * so the hybrid page gets its own server session and the classic SyncPlay manager of the main
 * app never receives hybrid group traffic.
 */
export function hybridDeviceId(appDeviceId: string): string {
    return `${appDeviceId}-hybrid`;
}

const GUEST_DEVICE_KEY = 'hybridSyncPlayGuestDeviceId';

/** Per-tab random device id for guests (sessionStorage, so two tabs are two members). */
export function guestDeviceId(storage: Pick<Storage, 'getItem' | 'setItem'> | null): string {
    const existing = storage?.getItem(GUEST_DEVICE_KEY);
    if (existing) return existing;
    const id = `guest-${randomId()}`;
    storage?.setItem(GUEST_DEVICE_KEY, id);
    return id;
}

const decodeOnce = (v: string) => {
    try {
        return decodeURIComponent(v);
    } catch {
        return v;
    }
};

/**
 * The main app's device, as plain text. The app's ApiClient keeps its client name and version
 * URL-encoded ("Jellyfin%20Web"); sent through an encoding header builder they would arrive as
 * "Jellyfin%20Web" while the device token says "Jellyfin Web", and the server would make two
 * sessions of one device: the one in the group would have no WebSocket and get no updates.
 */
export function appDeviceInfo(apiClient: { deviceId(): string; deviceName(): string; appName(): string; appVersion(): string }): DeviceInfo {
    return {
        deviceId: apiClient.deviceId(),
        deviceName: decodeOnce(apiClient.deviceName()),
        client: decodeOnce(apiClient.appName()),
        version: decodeOnce(apiClient.appVersion())
    };
}
