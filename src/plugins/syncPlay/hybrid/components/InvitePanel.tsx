import ContentCopy from '@mui/icons-material/ContentCopy';
import PersonAdd from '@mui/icons-material/PersonAdd';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import InputAdornment from '@mui/material/InputAdornment';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React, { type FC, useCallback, useEffect, useRef, useState } from 'react';

import globalize from 'lib/globalize';

import type { InviteInfo, Transport } from '../../shared/contracts';
import { HttpError } from '../../shared/transport/http';
import { hybridApi } from '../api';
import { buildInviteUrl } from '../links';

interface InvitePanelProps {
    transport: Transport;
    serverAddress: string;
    groupId: string;
    /** Create the invite immediately on mount (menu "Invite guest"). */
    autoCreate?: boolean;
}

async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // fall through: clipboard API needs a secure context
    }
    return false;
}

const InvitePanel: FC<InvitePanelProps> = ({ transport, serverAddress, groupId, autoCreate }) => {
    const [ invite, setInvite ] = useState<InviteInfo | null>(null);
    const [ url, setUrl ] = useState<string | null>(null);
    const [ copied, setCopied ] = useState<boolean | null>(null);
    const [ error, setError ] = useState<string | null>(null);
    const [ busy, setBusy ] = useState(false);
    const autoDone = useRef(false);

    const copy = useCallback(async (text: string) => {
        setCopied(await copyText(text));
    }, []);

    const create = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
            const info = await hybridApi.createInvite(transport, groupId);
            const link = buildInviteUrl(serverAddress, info);
            setInvite(info);
            setUrl(link);
            await copy(link);
        } catch (err) {
            if (err instanceof HttpError && err.status === 403) {
                setError(globalize.translate('HybridSyncPlayInviteNotInGroup'));
            } else {
                const detail = err instanceof HttpError ? `HTTP ${err.status}` : (err as Error)?.message;
                setError(globalize.translate('HybridSyncPlayInviteError') + (detail ? ` (${detail})` : ''));
            }
        } finally {
            setBusy(false);
        }
    }, [ transport, serverAddress, groupId, copy ]);

    useEffect(() => {
        if (autoCreate && !autoDone.current) {
            autoDone.current = true;
            void create();
        }
    }, [ autoCreate, create ]);

    return (
        <Stack spacing={1} sx={{ p: 2 }}>
            <Button variant='outlined' startIcon={<PersonAdd />} onClick={create} disabled={busy}>
                {globalize.translate('HybridSyncPlayCopyInvite')}
            </Button>
            {error && <Alert severity='error'>{error}</Alert>}
            {url && (
                <>
                    {copied === true && <Alert severity='success'>{globalize.translate('HybridSyncPlayInviteCopied')}</Alert>}
                    {copied === false && <Alert severity='info'>{globalize.translate('HybridSyncPlayInviteCopyManually')}</Alert>}
                    <TextField
                        size='small'
                        value={url}
                        onFocus={e => e.target.select()}
                        slotProps={{
                            input: {
                                readOnly: true,
                                endAdornment: (
                                    <InputAdornment position='end'>
                                        <IconButton
                                            edge='end'
                                            aria-label={globalize.translate('HybridSyncPlayCopyInvite')}
                                            onClick={() => { void copy(url); }}
                                        >
                                            <ContentCopy fontSize='small' />
                                        </IconButton>
                                    </InputAdornment>
                                )
                            }
                        }}
                    />
                    {invite && (
                        <Typography variant='caption' color='text.secondary'>
                            {globalize.translate('HybridSyncPlayInviteExpires',
                                new Date(invite.ExpiresAt).toLocaleString(), invite.MaxUses)}
                        </Typography>
                    )}
                </>
            )}
        </Stack>
    );
};

export default InvitePanel;
