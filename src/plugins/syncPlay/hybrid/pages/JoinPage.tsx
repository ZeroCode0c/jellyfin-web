import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { type FC, type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import loading from 'components/loading/loading';
import globalize from 'lib/globalize';
import { ServerConnections } from 'lib/jellyfin-apiclient';

import { guestDeviceId, hybridApi } from '../api';
import HybridRoom from '../components/HybridRoom';
import { closeTransport, createTransport, type DeviceInfo, redeemInvite } from '../deps';
import { resolveGuestServer } from '../links';
import { type HybridCredentials, useHybridConnection } from '../useHybridConnection';

const NAME_KEY = 'hybridSyncPlayGuestName';
const sessionKey = (invite: string) => `hybridSyncPlayGuest:${invite}`;

interface StoredGuest {
    baseUrl: string;
    accessToken: string;
    userName: string;
    groupId: string;
}

const safeStorage = (kind: 'localStorage' | 'sessionStorage'): Storage | null => {
    try {
        return window[kind];
    } catch {
        return null;
    }
};

const readStored = (invite: string): StoredGuest | null => {
    try {
        const raw = safeStorage('sessionStorage')?.getItem(sessionKey(invite));
        return raw ? JSON.parse(raw) as StoredGuest : null;
    } catch {
        return null;
    }
};

type Phase =
    | { kind: 'form'; error?: string }
    | { kind: 'redeeming' }
    | { kind: 'joining'; guest: StoredGuest }
    | { kind: 'room'; guest: StoredGuest }
    | { kind: 'left' };

/**
 * `#/syncplay/join?invite=TOKEN[&server=URL]` — public page for ephemeral guests. Works without
 * a stored server or login: the server base URL comes from `server=`, the configured ApiClient of
 * this origin, or the page URL itself.
 */
const JoinPage: FC = () => {
    const [ searchParams ] = useSearchParams();
    const invite = searchParams.get('invite');
    const serverParam = searchParams.get('server');

    const baseUrl = useMemo(() => {
        let knownServer: string | null = null;
        try {
            knownServer = ServerConnections.currentApiClient()?.serverAddress() ?? null;
        } catch {
            knownServer = null;
        }
        return resolveGuestServer({ serverParam, knownServer, pageUrl: window.location.href });
    }, [ serverParam ]);

    const device = useMemo<DeviceInfo>(() => ({
        deviceId: guestDeviceId(safeStorage('sessionStorage')),
        deviceName: 'SyncPlay guest (browser)',
        client: 'Jellyfin Web',
        version: __PACKAGE_JSON_VERSION__
    }), []);

    const [ displayName, setDisplayName ] = useState(() => safeStorage('localStorage')?.getItem(NAME_KEY) ?? '');
    const [ phase, setPhase ] = useState<Phase>(() => {
        const stored = invite ? readStored(invite) : null;
        return stored && stored.baseUrl === baseUrl ? { kind: 'joining', guest: stored } : { kind: 'form' };
    });

    useEffect(() => {
        loading.hide();
    }, []);

    const guest = phase.kind === 'joining' || phase.kind === 'room' ? phase.guest : null;
    const credentials = useMemo<HybridCredentials | null>(() => (guest ? {
        baseUrl: guest.baseUrl,
        accessToken: guest.accessToken,
        device,
        userName: guest.userName
    } : null), [ guest, device ]);
    const { transport, error: connectionError } = useHybridConnection(credentials);

    const forget = useCallback(() => {
        if (invite) safeStorage('sessionStorage')?.removeItem(sessionKey(invite));
    }, [ invite ]);

    // connection failed (expired guest, server gone): back to the form
    useEffect(() => {
        if (connectionError) {
            forget();
            setPhase({ kind: 'form', error: globalize.translate('HybridSyncPlayConnectionError', connectionError.message) });
        }
    }, [ connectionError, forget ]);

    // connected: join the invite's group
    useEffect(() => {
        if (!transport || phase.kind !== 'joining') return;
        let alive = true;
        hybridApi.joinGroup(transport, phase.guest.groupId)
            .then(() => { if (alive) setPhase({ kind: 'room', guest: phase.guest }); })
            .catch(err => {
                if (!alive) return;
                forget();
                setPhase({ kind: 'form', error: globalize.translate('HybridSyncPlayConnectionError', String(err?.message ?? err)) });
            });
        return () => {
            alive = false;
        };
    }, [ transport, phase, forget ]);

    const onSubmit = useCallback((e: FormEvent) => {
        e.preventDefault();
        const name = displayName.trim();
        if (!invite || !name) return;
        safeStorage('localStorage')?.setItem(NAME_KEY, name);
        setPhase({ kind: 'redeeming' });
        redeemInvite(baseUrl, invite, name, device)
            .then(result => {
                const stored: StoredGuest = {
                    baseUrl,
                    accessToken: result.AccessToken,
                    userName: result.UserName,
                    groupId: result.GroupId
                };
                safeStorage('sessionStorage')?.setItem(sessionKey(invite), JSON.stringify(stored));
                setPhase({ kind: 'joining', guest: stored });
            })
            .catch(err => {
                const status = (err as { status?: number })?.status;
                setPhase({
                    kind: 'form',
                    error: status && status >= 400 && status < 500 ?
                        globalize.translate('HybridSyncPlayInviteInvalid') :
                        globalize.translate('HybridSyncPlayConnectionError', String(err?.message ?? err))
                });
            });
    }, [ baseUrl, device, displayName, invite ]);

    const onLeave = useCallback(() => {
        const current = guest;
        forget();
        setPhase({ kind: 'left' });
        if (!current) return;
        // Leave and drop the ephemeral account's session; the server deletes the guest later.
        const t = createTransport({ baseUrl: current.baseUrl, accessToken: current.accessToken, ...device });
        hybridApi.leaveGroup(t)
            .catch(() => undefined)
            .then(() => hybridApi.logout(t))
            .catch(() => undefined)
            .then(() => closeTransport(t))
            .catch(() => undefined);
    }, [ guest, device, forget ]);

    if (phase.kind === 'room' && transport) {
        return (
            <HybridRoom
                transport={transport}
                baseUrl={phase.guest.baseUrl}
                accessToken={phase.guest.accessToken}
                groupId={phase.guest.groupId}
                isGuest
                onLeave={onLeave}
            />
        );
    }

    return (
        <Box sx={{ minHeight: '100vh', bgcolor: 'background.default', display: 'flex', justifyContent: 'center', p: 2 }}>
            <Paper sx={{ width: '100%', maxWidth: 440, alignSelf: 'flex-start', p: 3, mt: { xs: 2, md: 10 } }}>
                <Typography variant='h5' sx={{ mb: 1 }}>{globalize.translate('HybridSyncPlayJoinTitle')}</Typography>
                <Typography variant='body2' color='text.secondary' sx={{ mb: 2 }}>
                    {globalize.translate('HybridSyncPlayJoinDescription')}
                </Typography>

                {!invite && <Alert severity='error'>{globalize.translate('HybridSyncPlayInviteMissing')}</Alert>}

                {invite && phase.kind === 'form' && (
                    <form onSubmit={onSubmit}>
                        <Stack spacing={2}>
                            {phase.error && <Alert severity='error'>{phase.error}</Alert>}
                            <TextField
                                label={globalize.translate('HybridSyncPlayDisplayName')}
                                value={displayName}
                                onChange={e => setDisplayName(e.target.value)}
                                slotProps={{ htmlInput: { maxLength: 40 } }}
                                required
                            />
                            <Button type='submit' variant='contained' disabled={!displayName.trim()}>
                                {globalize.translate('HybridSyncPlayJoin')}
                            </Button>
                            <Typography variant='caption' color='text.secondary'>{baseUrl}</Typography>
                        </Stack>
                    </form>
                )}

                {(phase.kind === 'redeeming' || phase.kind === 'joining' || phase.kind === 'room') && (
                    <Stack direction='row' spacing={2} alignItems='center'>
                        <CircularProgress size={24} />
                        <Typography>{globalize.translate('HybridSyncPlayJoining')}</Typography>
                    </Stack>
                )}

                {phase.kind === 'left' && (
                    <Stack spacing={2}>
                        <Alert severity='info'>{globalize.translate('HybridSyncPlayGuestLeft')}</Alert>
                        <Button variant='outlined' onClick={() => setPhase({ kind: 'form' })}>
                            {globalize.translate('HybridSyncPlayJoin')}
                        </Button>
                    </Stack>
                )}
            </Paper>
        </Box>
    );
};

export default JoinPage;
