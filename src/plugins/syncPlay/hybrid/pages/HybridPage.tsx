import ArrowBack from '@mui/icons-material/ArrowBack';
import ConnectedTv from '@mui/icons-material/ConnectedTv';
import GroupAdd from '@mui/icons-material/GroupAdd';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import React, { type FC, useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import loading from 'components/loading/loading';
import { useApi } from 'hooks/useApi';
import globalize from 'lib/globalize';
import { ServerConnections } from 'lib/jellyfin-apiclient';

import type { GroupInfoDto } from '../../shared/contracts';
import { fetchHybridDeviceToken, hybridApi } from '../api';
import HybridRoom from '../components/HybridRoom';
import { isHybridGroup } from '../links';
import { type HybridCredentials, useHybridConnection } from '../useHybridConnection';

type Phase =
    | { kind: 'connecting' }
    | { kind: 'lobby'; groups: GroupInfoDto[] }
    | { kind: 'joining' }
    | { kind: 'room'; groupId: string }
    | { kind: 'error'; message: string };

const errorText = (err: unknown) => String((err as Error)?.message ?? err);

/** `#/syncplay/hybrid[?groupId=..|create=1][&invite=1][&item=..]` — logged-in users. */
const HybridPage: FC = () => {
    const navigate = useNavigate();
    const [ searchParams, setSearchParams ] = useSearchParams();
    const { user } = useApi();
    const groupIdParam = searchParams.get('groupId');
    const create = searchParams.get('create') === '1';
    const autoInvite = searchParams.get('invite') === '1';
    const itemParam = searchParams.get('item');

    const apiClient = ServerConnections.currentApiClient();
    const [ credentials, setCredentials ] = useState<HybridCredentials | null>(null);
    const [ tokenError, setTokenError ] = useState<string | null>(null);
    useEffect(() => {
        if (!apiClient) return;
        let cancelled = false;
        const baseUrl = apiClient.serverAddress();
        const appDevice = {
            deviceId: apiClient.deviceId(),
            deviceName: apiClient.deviceName(),
            client: apiClient.appName(),
            version: apiClient.appVersion()
        };
        fetchHybridDeviceToken(baseUrl, appDevice, apiClient.accessToken())
            .then(({ AccessToken, DeviceId }) => {
                if (!cancelled) setCredentials({ baseUrl, accessToken: AccessToken, device: { ...appDevice, deviceId: DeviceId } });
            })
            .catch((err: unknown) => {
                if (!cancelled) setTokenError(errorText(err));
            });
        return () => {
            cancelled = true;
        };
    }, [ apiClient ]);
    const userId = apiClient?.getCurrentUserId();

    const { transport, error: connectionError } = useHybridConnection(credentials);
    const [ phase, setPhase ] = useState<Phase>({ kind: 'connecting' });
    const joinedRef = useRef<string | null>(null);

    useEffect(() => {
        loading.hide();
    }, []);

    useEffect(() => {
        if (tokenError) {
            setPhase({ kind: 'error', message: globalize.translate('HybridSyncPlayConnectionError', tokenError) });
        }
    }, [ tokenError ]);

    useEffect(() => {
        if (connectionError) {
            setPhase({ kind: 'error', message: globalize.translate('HybridSyncPlayConnectionError', connectionError.message) });
        }
    }, [ connectionError ]);

    useEffect(() => {
        if (!transport) return;
        let alive = true;
        const fail = (err: unknown) => {
            if (alive) setPhase({ kind: 'error', message: errorText(err) });
        };

        if (create && !groupIdParam) {
            setPhase({ kind: 'joining' });
            hybridApi.createGroup(transport, globalize.translate('SyncPlayGroupDefaultTitle', user?.Name ?? ''))
                .then(group => {
                    if (!alive) return;
                    joinedRef.current = group.GroupId;
                    const next: Record<string, string> = { groupId: group.GroupId };
                    if (autoInvite) next.invite = '1';
                    if (itemParam) next.item = itemParam;
                    setSearchParams(next, { replace: true });
                })
                .catch(fail);
        } else if (groupIdParam) {
            setPhase({ kind: 'joining' });
            const join = joinedRef.current === groupIdParam ?
                Promise.resolve() :
                hybridApi.joinGroup(transport, groupIdParam);
            join
                .then(() => {
                    joinedRef.current = groupIdParam;
                    return itemParam ? hybridApi.setQueue(transport, [ itemParam ]) : undefined;
                })
                .then(() => {
                    if (!alive) return;
                    if (itemParam) {
                        // drop `item` so a reload does not reset the queue
                        const next: Record<string, string> = { groupId: groupIdParam };
                        if (autoInvite) next.invite = '1';
                        setSearchParams(next, { replace: true });
                        return;
                    }
                    setPhase({ kind: 'room', groupId: groupIdParam });
                })
                .catch(fail);
        } else {
            if (joinedRef.current) {
                joinedRef.current = null;
                transport.post('SyncPlay/Leave').catch(() => undefined);
            }
            hybridApi.listGroups(transport)
                .then(groups => { if (alive) setPhase({ kind: 'lobby', groups: (groups ?? []).filter(isHybridGroup) }); })
                .catch(fail);
        }
        return () => {
            alive = false;
        };
    // user name only matters for the default title at creation time
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ transport, groupIdParam, create, autoInvite, itemParam, setSearchParams ]);

    const onLeave = useCallback(() => {
        const done = () => navigate(-1);
        if (transport) {
            joinedRef.current = null;
            transport.post('SyncPlay/Leave').catch(() => undefined).then(done, done);
        } else {
            done();
        }
    }, [ navigate, transport ]);

    if (phase.kind === 'room' && transport && credentials) {
        return (
            <HybridRoom
                transport={transport}
                baseUrl={credentials.baseUrl}
                accessToken={credentials.accessToken}
                groupId={phase.groupId}
                isGuest={false}
                userId={userId}
                autoInvite={autoInvite}
                onLeave={onLeave}
            />
        );
    }

    return (
        <Box sx={{ minHeight: '100vh', bgcolor: 'background.default', display: 'flex', justifyContent: 'center', p: 2 }}>
            <Paper sx={{ width: '100%', maxWidth: 520, alignSelf: 'flex-start', p: 2, mt: { xs: 2, md: 8 } }}>
                <Stack direction='row' alignItems='center' spacing={1} sx={{ mb: 2 }}>
                    <Button startIcon={<ArrowBack />} onClick={() => navigate(-1)}>
                        {globalize.translate('HybridSyncPlayBack')}
                    </Button>
                    <Typography variant='h5' sx={{ flexGrow: 1 }}>{globalize.translate('HybridSyncPlayTitle')}</Typography>
                </Stack>

                {(phase.kind === 'connecting' || phase.kind === 'joining') && (
                    <Stack direction='row' spacing={2} alignItems='center'>
                        <CircularProgress size={24} />
                        <Typography>{globalize.translate(phase.kind === 'connecting' ? 'HybridSyncPlayConnecting' : 'HybridSyncPlayJoining')}</Typography>
                    </Stack>
                )}

                {phase.kind === 'error' && (
                    <Stack spacing={2}>
                        <Alert severity='error'>{phase.message}</Alert>
                        <Button onClick={() => setSearchParams({}, { replace: true })}>
                            {globalize.translate('HybridSyncPlayGroups')}
                        </Button>
                    </Stack>
                )}

                {phase.kind === 'lobby' && (
                    <Stack spacing={2}>
                        <Typography variant='body2' color='text.secondary'>
                            {globalize.translate('HybridSyncPlayNewGroupDescription')}
                        </Typography>
                        <Typography variant='subtitle2'>{globalize.translate('HybridSyncPlayGroups')}</Typography>
                        {phase.groups.length === 0 ? (
                            <Typography variant='body2'>{globalize.translate('HybridSyncPlayNoGroups')}</Typography>
                        ) : (
                            <List dense disablePadding>
                                {phase.groups.map(group => (
                                    <ListItemButton key={group.GroupId} onClick={() => setSearchParams({ groupId: group.GroupId })}>
                                        <ListItemIcon><ConnectedTv /></ListItemIcon>
                                        <ListItemText primary={group.GroupName} secondary={group.Participants.join(', ')} />
                                    </ListItemButton>
                                ))}
                            </List>
                        )}
                        <Button variant='contained' startIcon={<GroupAdd />} onClick={() => setSearchParams({ create: '1' })}>
                            {globalize.translate('HybridSyncPlayNewGroup')}
                        </Button>
                    </Stack>
                )}
            </Paper>
        </Box>
    );
};

export default HybridPage;
