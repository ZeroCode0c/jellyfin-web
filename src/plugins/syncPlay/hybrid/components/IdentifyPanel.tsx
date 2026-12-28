import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import React, { type FC, useEffect, useState } from 'react';

import globalize from 'lib/globalize';

import type { IdentifyCandidate, Transport } from '../../shared/contracts';
import { hybridApi } from '../api';
import { spqh1 } from '../deps';
import { candidateLabel, pickAutoCandidate } from '../identify';

const TICKS_PER_MS = 10000;

type IdentifyState =
    | { kind: 'idle' }
    | { kind: 'searching' }
    | { kind: 'queued'; item: IdentifyCandidate }
    | { kind: 'choose'; candidates: IdentifyCandidate[] }
    | { kind: 'none' }
    | { kind: 'error'; message: string };

export interface IdentifyPanelProps {
    transport: Transport;
    /** The local file this member chose, if any. */
    file: File | null;
    durationMs: number | null;
    /** Whether the group already has something queued. */
    hasQueue: boolean;
}

const readFileRange = (file: File) => async (offset: number, length: number) => (
    new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
);

/**
 * Choosing a local file is enough: while nothing is queued, finds the file in the library and
 * queues it (or asks which one, or says it is not in the library).
 */
const IdentifyPanel: FC<IdentifyPanelProps> = ({ transport, file, durationMs, hasQueue }) => {
    const [ state, setState ] = useState<IdentifyState>({ kind: 'idle' });

    useEffect(() => {
        if (!file) {
            setState({ kind: 'idle' });
            return;
        }
        if (hasQueue) return; // keep showing what was queued
        let alive = true;
        setState({ kind: 'searching' });
        (async () => {
            const quickHash = await spqh1(readFileRange(file), file.size);
            const candidates = (await hybridApi.identify(transport, {
                QuickHash: quickHash,
                FileSizeBytes: file.size,
                FileName: file.name,
                DurationTicks: durationMs ? Math.round(durationMs * TICKS_PER_MS) : null
            })) ?? [];
            if (!alive) return;
            const auto = pickAutoCandidate(candidates);
            if (auto) {
                await hybridApi.setQueue(transport, [ auto.ItemId ]);
                if (alive) setState({ kind: 'queued', item: auto });
            } else {
                setState(candidates.length ? { kind: 'choose', candidates } : { kind: 'none' });
            }
        })().catch((err: unknown) => {
            if (alive) setState({ kind: 'error', message: String((err as Error)?.message ?? err) });
        });
        return () => {
            alive = false;
        };
    // `hasQueue` turning true after our own queueing must not restart the search
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ file, durationMs, transport ]);

    const queue = (item: IdentifyCandidate) => {
        hybridApi.setQueue(transport, [ item.ItemId ])
            .then(() => setState({ kind: 'queued', item }))
            .catch((err: unknown) => setState({ kind: 'error', message: String((err as Error)?.message ?? err) }));
    };

    switch (state.kind) {
        case 'searching':
            return <Alert severity='info'>{globalize.translate('HybridSyncPlayIdentifySearching')}</Alert>;
        case 'queued':
            return (
                <Alert severity='success'>
                    {globalize.translate(state.item.Match === 'Hash' ? 'HybridSyncPlayIdentifyQueuedHash' : 'HybridSyncPlayIdentifyQueuedName', candidateLabel(state.item))}
                </Alert>
            );
        case 'choose':
            return (
                <Alert severity='info'>
                    {globalize.translate('HybridSyncPlayIdentifyChoose')}
                    <Stack spacing={0.5} sx={{ mt: 1 }}>
                        {state.candidates.map(c => (
                            <Button key={c.ItemId} size='small' variant='outlined' onClick={() => queue(c)}>
                                {candidateLabel(c)}
                            </Button>
                        ))}
                    </Stack>
                </Alert>
            );
        case 'none':
            return <Alert severity='warning'>{globalize.translate('HybridSyncPlayIdentifyNone')}</Alert>;
        case 'error':
            return <Alert severity='error'>{globalize.translate('HybridSyncPlayIdentifyError', state.message)}</Alert>;
        default:
            return null;
    }
};

export default IdentifyPanel;
