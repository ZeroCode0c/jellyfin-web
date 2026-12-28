/** Small typed wrappers over the Transport for the hybrid pages. */
import type { ContentDescriptor, GroupInfoDto, HybridGroupState, InviteInfo, Transport } from '../shared/contracts';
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

/** `Authorization` header value (used for keepalive requests on page unload). */
export function authorizationHeader(device: DeviceInfo, token?: string): string {
    const q = (v: string) => v.replace(/"/g, '');
    let header = `MediaBrowser Client="${q(device.client)}", Device="${encodeURIComponent(device.deviceName)}", DeviceId="${q(device.deviceId)}", Version="${q(device.version)}"`;
    if (token) header += `, Token="${q(token)}"`;
    return header;
}

/** Best effort `SyncPlay/Leave` that survives page unload. */
export function leaveOnUnload(baseUrl: string, device: DeviceInfo, token: string): void {
    try {
        void fetch(joinUrl(baseUrl, 'SyncPlay/Leave'), {
            method: 'POST',
            keepalive: true,
            headers: { Authorization: authorizationHeader(device, token), 'Content-Type': 'application/json' },
            body: '{}'
        }).catch(() => undefined);
    } catch {
        // ignore: the server drops the member when the WebSocket closes
    }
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
