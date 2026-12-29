import ContentCopy from '@mui/icons-material/ContentCopy';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { type FC, useCallback, useEffect, useState } from 'react';

import globalize from 'lib/globalize';
import { copy } from 'scripts/clipboard';

import type { InviteInfo, Transport } from '../../shared/contracts';
import { HttpError } from '../../shared/transport/http';
import { getOrCreateInvite, isInviteUsable } from '../api';
import { buildInviteUrl, buildMpvInviteUrl } from '../links';

interface InvitePanelProps {
    transport: Transport;
    serverAddress: string;
    groupId: string;
    /** An invite is used up as guests join: a change here looks for one that still has room. */
    memberCount: number;
    /** Show the link right away (menu "Invite guest"). */
    initiallyOpen?: boolean;
    /** What the group is watching, so the mpv link can name it. */
    itemId?: string | null;
}

const InvitePanel: FC<InvitePanelProps> = ({ transport, serverAddress, groupId, memberCount, initiallyOpen, itemId }) => {
    const [ invite, setInvite ] = useState<InviteInfo | null>(null);
    const [ open, setOpen ] = useState(!!initiallyOpen);
    const [ copied, setCopied ] = useState<boolean | null>(null);
    const [ error, setError ] = useState<string | null>(null);

    // The link is ready before the click: browsers only let a page copy during the click itself,
    // not after waiting for the server (and over plain http there is no other way to copy).
    useEffect(() => {
        let alive = true;
        getOrCreateInvite(transport, groupId)
            .then(info => {
                if (alive) setInvite(info);
            })
            .catch(() => undefined); // the click tries again and reports it
        return () => {
            alive = false;
        };
    }, [ transport, groupId, memberCount ]);

    const copyInvite = useCallback((info: InviteInfo) => (
        copy(buildInviteUrl(serverAddress, info)).then(() => setCopied(true), () => setCopied(false))
    ), [ serverAddress ]);

    const onCopy = useCallback(() => {
        setOpen(true);
        setError(null);
        if (invite && isInviteUsable(invite)) {
            void copyInvite(invite);
            return;
        }
        getOrCreateInvite(transport, groupId)
            .then(info => {
                setInvite(info);
                return copyInvite(info);
            })
            .catch((err: unknown) => {
                if (err instanceof HttpError && err.status === 403) {
                    setError(globalize.translate('HybridSyncPlayInviteNotInGroup'));
                } else {
                    const detail = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error)?.message;
                    setError(globalize.translate('HybridSyncPlayInviteError') + (detail ? ` (${detail})` : ''));
                }
            });
    }, [ invite, copyInvite, transport, groupId ]);

    return (
        <Stack spacing={1} sx={{ p: 2 }}>
            <Button variant='outlined' startIcon={<ContentCopy />} onClick={onCopy}>
                {globalize.translate('HybridSyncPlayCopyInvite')}
            </Button>
            {error && <Alert severity='error'>{error}</Alert>}
            {open && invite && (
                <>
                    {copied === true && <Alert severity='success'>{globalize.translate('HybridSyncPlayInviteCopied')}</Alert>}
                    {copied === false && <Alert severity='info'>{globalize.translate('HybridSyncPlayInviteCopyManually')}</Alert>}
                    <TextField
                        size='small'
                        value={buildInviteUrl(serverAddress, invite)}
                        onFocus={e => e.target.select()}
                        slotProps={{ input: { readOnly: true }, htmlInput: { 'aria-label': 'invite link' } }}
                    />
                    <Typography variant='caption' color='text.secondary'>
                        {globalize.translate('HybridSyncPlayInviteExpires',
                            new Date(invite.ExpiresAt).toLocaleString(), invite.MaxUses)}
                    </Typography>
                    {/*
                      * The same invite, pointed at a page that does nothing but hand it to mpv.
                      * For somebody who is going to watch in mpv anyway, the web room is a stop
                      * on the way to nowhere: this link is one step from the message to playing.
                      */}
                    <Typography variant='caption' color='text.secondary'>
                        {globalize.translate('HybridSyncPlayInviteForMpv')}
                    </Typography>
                    <TextField
                        size='small'
                        value={buildMpvInviteUrl(serverAddress, invite.Token, itemId)}
                        onFocus={e => e.target.select()}
                        slotProps={{ input: { readOnly: true }, htmlInput: { 'aria-label': 'mpv link' } }}
                    />
                </>
            )}
        </Stack>
    );
};

export default InvitePanel;
