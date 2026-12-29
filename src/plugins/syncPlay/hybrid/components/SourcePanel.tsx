import Cloud from '@mui/icons-material/Cloud';
import FolderOpen from '@mui/icons-material/FolderOpen';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import React, { type ChangeEvent, type FC, useCallback, useRef } from 'react';

import globalize from 'lib/globalize';

import type { ContentDescriptor, MemberSourceStatus } from '../../shared/contracts';
import { describeCompatibility } from '../compat';
import type { LocalFileReport } from '../deps';
import { formatTime } from '../format';
import { statusColor, statusLabel } from './MemberList';

export type SourceChoice =
    | { kind: 'Local'; file: File; report: LocalFileReport }
    | { kind: 'Stream' };

export type ProbeState =
    | { status: 'idle' }
    | { status: 'probing'; fileName: string }
    | { status: 'error'; fileName: string; message: string };

interface SourcePanelProps {
    canStream: boolean;
    choice: SourceChoice | null;
    probe: ProbeState;
    playing: ContentDescriptor | null;
    ownSource: MemberSourceStatus | null;
    onPickFile(file: File): void;
    onUseStream(): void;
    /** Makes the chosen file what the group watches; absent for guests. */
    onWatchFile?(): void;
}

const severityOf = (status: MemberSourceStatus['Status']) => {
    const color = statusColor(status);
    return color === 'default' ? 'info' : color;
};

const SourcePanel: FC<SourcePanelProps> = ({ canStream, choice, probe, playing, ownSource, onPickFile, onUseStream, onWatchFile }) => {
    const inputRef = useRef<HTMLInputElement>(null);

    const onInputChange = useCallback((e: ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file) onPickFile(file);
        e.target.value = '';
    }, [ onPickFile ]);

    const openPicker = useCallback(() => inputRef.current?.click(), []);

    const isOtherFile = choice?.kind === 'Local'
        && (ownSource?.Status === 'Incompatible' || ownSource?.Status === 'NeedsAlignment');
    const report = choice?.kind === 'Local' ? choice.report : null;

    return (
        <Stack spacing={1} sx={{ p: 2 }}>
            <input
                ref={inputRef}
                type='file'
                accept='video/*,.mkv,.mp4,.m4v,.webm,.mov,.avi,.ts'
                hidden
                onChange={onInputChange}
            />

            {!playing && choice?.kind !== 'Local' && (
                <Alert severity='info'>{globalize.translate('HybridSyncPlayPickFileHint')}</Alert>
            )}
            {playing && !choice && (
                <Alert severity='info'>{globalize.translate('HybridSyncPlayWaitingForFile', playing.Name)}</Alert>
            )}

            <Stack direction='row' spacing={1} flexWrap='wrap' useFlexGap>
                <Button
                    variant={choice?.kind === 'Local' ? 'outlined' : 'contained'}
                    startIcon={<FolderOpen />}
                    onClick={openPicker}
                    disabled={probe.status === 'probing'}
                >
                    {globalize.translate(choice?.kind === 'Local' ? 'HybridSyncPlayChangeFile' : 'HybridSyncPlayPickFile')}
                </Button>
                {canStream && (
                    <Button
                        variant={choice?.kind === 'Stream' ? 'contained' : 'outlined'}
                        startIcon={<Cloud />}
                        onClick={onUseStream}
                        disabled={choice?.kind === 'Stream'}
                    >
                        {globalize.translate('HybridSyncPlayUseStream')}
                    </Button>
                )}
            </Stack>

            {probe.status === 'probing' && (
                <Stack direction='row' spacing={1} alignItems='center'>
                    <CircularProgress size={18} />
                    <Typography variant='body2'>{globalize.translate('HybridSyncPlayProbing', probe.fileName)}</Typography>
                </Stack>
            )}
            {probe.status === 'error' && (
                <Alert severity='error'>{probe.fileName}: {probe.message}</Alert>
            )}

            {choice?.kind === 'Local' && report && (
                <>
                    <Typography variant='body2' sx={{ wordBreak: 'break-all' }}>{choice.file.name}</Typography>
                    <Typography variant='caption' color='text.secondary'>
                        {globalize.translate('HybridSyncPlayProbeReport',
                            report.container || '?',
                            report.videoCodec || '?',
                            report.audioCodec || '?',
                            formatTime(report.durationMs))}
                    </Typography>
                    {describeCompatibility(report, playing).map(m => (
                        <Alert key={m.key} severity={m.severity}>
                            {globalize.translate(m.key, ...(m.args ?? []))}
                        </Alert>
                    ))}
                </>
            )}

            {ownSource && choice && (
                <Alert severity={severityOf(ownSource.Status)}>
                    {globalize.translate('HybridSyncPlayServerVerdict', statusLabel(ownSource.Status))}
                </Alert>
            )}
            {onWatchFile && isOtherFile && (
                <Button variant='outlined' onClick={onWatchFile}>
                    {globalize.translate('HybridSyncPlayWatchThisFile')}
                </Button>
            )}
        </Stack>
    );
};

export default SourcePanel;
