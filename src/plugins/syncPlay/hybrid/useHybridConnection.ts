import { useEffect, useState } from 'react';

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
 * component. On unmount it leaves the SyncPlay group and closes the socket.
 *
 * A page unload does not leave: a reload would drop the member from its group (and delete the
 * group when it was alone). The server keeps a hybrid member's place for a while after its
 * socket closes and lets it rejoin; a closed tab leaves when that time is up.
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

        return () => {
            alive = false;
            setTransport(null);
            t.post('SyncPlay/Leave')
                .catch(() => undefined)
                .then(() => closeTransport(t), () => closeTransport(t));
        };
    }, [ baseUrl, accessToken, deviceId, deviceName, client, version, userName ]);

    return { transport, error };
}
