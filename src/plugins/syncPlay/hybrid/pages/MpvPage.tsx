import OpenInNew from '@mui/icons-material/OpenInNew';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Link from '@mui/material/Link';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { type FC, useCallback, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import globalize from 'lib/globalize';
import { ServerConnections } from 'lib/jellyfin-apiclient';

import { buildHandoffUrl } from '../../shared/handoff';
import { buildInviteUrl, resolveGuestServer } from '../links';

/**
 * `#/syncplay/mpv?invite=TOKEN[&item=ID][&server=URL]` — one step from a link to watching.
 *
 * Whoever receives this link has no account here and does not need one, and has no reason to sit
 * in a web room either: they are going to watch in mpv. So this page is not a room. It is the
 * shortest thing that can exist between an https link, which survives being pasted into any chat
 * window, and a `syncplay-mpv://` link, which does not: it hands the invite to the client and
 * says what to do if nothing happens.
 *
 * Public, like the join page: no stored server and no login.
 */
const MpvPage: FC = () => {
    const [ params ] = useSearchParams();
    const invite = params.get('invite') ?? '';
    const itemId = params.get('item');
    const [ opened, setOpened ] = useState(false);
    const [ name, setName ] = useState('');

    const server = useMemo(() => resolveGuestServer({
        serverParam: params.get('server'),
        knownServer: ServerConnections.currentApiClient()?.serverAddress(),
        pageUrl: window.location.href
    }), [ params ]);

    // The client is told the invite as a link, which is what it already knows how to redeem.
    const handoffUrl = useMemo(() => {
        if (!invite) return null;
        return buildHandoffUrl({
            inviteUrl: buildInviteUrl(server, { Token: invite, JoinPath: '' }),
            itemId: itemId ?? undefined,
            // Asked here rather than by the client: this is a page, and a page can ask. Left out
            // when empty, and then the client falls back to its own default name.
            name: name.trim() || undefined
        });
    }, [ invite, itemId, name, server ]);

    const open = useCallback(() => {
        if (!handoffUrl) return;
        setOpened(true);
        window.location.href = handoffUrl;
    }, [ handoffUrl ]);

    /*
     * Deliberately not opened on arrival. The name field above would never be seen if the client
     * launched the instant the page did, and a browser asking "open this application?" before
     * anybody has read the page is its own kind of confusing. One click is still one step.
     */

    return (
        <Box sx={{ display: 'flex', justifyContent: 'center', p: 3 }}>
            <Paper sx={{ p: 3, maxWidth: 640, width: '100%' }}>
                <Stack spacing={2}>
                    <Typography variant='h5'>{globalize.translate('HybridSyncPlayMpvHandoffTitle')}</Typography>

                    {!invite && (
                        <Alert severity='error'>{globalize.translate('HybridSyncPlayMpvHandoffNoInvite')}</Alert>
                    )}

                    {invite && (
                        <>
                            <Typography variant='body2'>
                                {globalize.translate('HybridSyncPlayMpvHandoffExplain')}
                            </Typography>

                            <TextField
                                size='small'
                                fullWidth
                                label={globalize.translate('HybridSyncPlayMpvHandoffName')}
                                value={name}
                                onChange={e => setName(e.target.value)}
                                slotProps={{ htmlInput: { maxLength: 40, 'aria-label': 'display name' } }}
                            />

                            <Button
                                variant='contained'
                                size='large'
                                startIcon={<OpenInNew />}
                                onClick={open}
                            >
                                {globalize.translate('HybridSyncPlayMpvHandoffOpen')}
                            </Button>

                            {opened && (
                                <Alert severity='info'>
                                    {globalize.translate('HybridSyncPlayMpvHandoffNothingHappened')}
                                </Alert>
                            )}

                            <Typography variant='caption'>
                                {globalize.translate('HybridSyncPlayMpvHandoffCommand')}
                            </Typography>
                            <TextField
                                size='small'
                                fullWidth
                                value={handoffUrl ?? ''}
                                slotProps={{ htmlInput: { readOnly: true, 'aria-label': 'syncplay-mpv link' } }}
                            />

                            <Typography variant='caption'>
                                <Link href='https://github.com/ZeroCode0c/syncplay-mpv' target='_blank' rel='noopener'>
                                    {globalize.translate('HybridSyncPlayMpvHandoffGetClient')}
                                </Link>
                            </Typography>
                        </>
                    )}
                </Stack>
            </Paper>
        </Box>
    );
};

export default MpvPage;
