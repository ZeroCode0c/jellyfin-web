import { useEffect, useState } from 'react';

import { leaveOnUnload } from './api';
import { closeTransport, connectTransport, createTransport, type DeviceInfo, type HostTransport } from './deps';

export interface HybridCredentials {
    baseUrl: string;
    accessToken: string;
    device: DeviceInfo;
    /** Own user name: lets the transport find its session id when `GET Sessions` is forbidden (guests). */
    userName?: string;
}

/** FetchTransport keeps reconnecting forever; the pages give up waiting after this long. */
const CONNECT_TIMEOUT_MS = 20_000;

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out connecting to the server')), ms);
        p.then(() => {
            clearTimeout(timer);
            resolve();
        }, err => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

/**
 * Opens a FetchTransport for the given credentials and keeps it for the lifetime of the
 * component. On unmount (or page unload) it leaves the SyncPlay group and closes the socket.
 */
export function useHybridConnection(credentials: HybridCredentials | null) {
    const [ transport, setTransport ] = useState<HostTransport | null>(null);
    const [ error, setError ] = useState<Error | null>(null);

    const baseUrl = credentials?.baseUrl;
    const accessToken = credentials?.accessToken;
    const deviceId = credentials?.device.deviceId;
    const deviceName = credentials?.device.deviceName;
    const client = credentials?.device.client;
    const version = credentials?.device.version;
    const userName = credentials?.userName;

    useEffect(() => {
        if (!baseUrl || !accessToken || !deviceId || !deviceName || !client || !version) return;
        const device = { deviceId, deviceName, client, version };
        let alive = true;
        const t = createTransport({ baseUrl, accessToken, ...device, userName });
        setError(null);
        withTimeout(connectTransport(t), CONNECT_TIMEOUT_MS)
            .then(() => {
                if (alive) setTransport(t);
            })
            .catch(err => {
                closeTransport(t);
                if (alive) setError(err instanceof Error ? err : new Error(String(err)));
            });

        const onUnload = () => leaveOnUnload(baseUrl, device, accessToken);
        window.addEventListener('pagehide', onUnload);

        return () => {
            alive = false;
            window.removeEventListener('pagehide', onUnload);
            setTransport(null);
            t.post('SyncPlay/Leave')
                .catch(() => undefined)
                .then(() => closeTransport(t), () => closeTransport(t));
        };
    }, [ baseUrl, accessToken, deviceId, deviceName, client, version, userName ]);

    return { transport, error };
}
