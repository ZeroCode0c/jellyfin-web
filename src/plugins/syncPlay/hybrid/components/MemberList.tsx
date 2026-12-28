import Star from '@mui/icons-material/Star';
import Chip from '@mui/material/Chip';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import React, { type FC } from 'react';

import globalize from 'lib/globalize';

import type { HybridGroupState, SourceMatchStatus } from '../../shared/contracts';

export const statusColor = (status?: SourceMatchStatus | null) => {
    switch (status) {
        case 'ExactMatch':
        case 'Aligned':
            return 'success';
        case 'NeedsAlignment':
            return 'warning';
        case 'Incompatible':
            return 'error';
        default:
            return 'default';
    }
};

export const statusLabel = (status?: SourceMatchStatus | null) => (
    globalize.translate(`HybridSyncPlayStatus${status || 'None'}`)
);

interface MemberListProps {
    state: HybridGroupState | null;
    ownSessionId: string | null;
}

const MemberList: FC<MemberListProps> = ({ state, ownSessionId }) => {
    const members = state?.Members ?? [];
    const sourceLabel = (source: HybridGroupState['Members'][number]['Source']) => {
        if (!source) return statusLabel(null);
        const kind = globalize.translate(`HybridSyncPlayKind${source.Kind}`);
        return `${kind} · ${statusLabel(source.Status)}`;
    };

    return (
        <>
            <Typography variant='subtitle2' sx={{ px: 2, pt: 1 }}>
                {globalize.translate('HybridSyncPlayMembers')} ({members.length})
            </Typography>
            <List dense disablePadding>
                {members.map(member => {
                    const isYou = member.SessionId === ownSessionId;
                    return (
                        <ListItem key={member.SessionId} sx={{ alignItems: 'flex-start' }}>
                            <ListItemIcon sx={{ minWidth: 32, mt: 0.5 }}>
                                {member.IsLeader && (
                                    <Star color='warning' titleAccess={globalize.translate('HybridSyncPlayLeader')} />
                                )}
                            </ListItemIcon>
                            <ListItemText
                                disableTypography
                                primary={
                                    <Stack direction='row' spacing={0.5} alignItems='center' flexWrap='wrap' useFlexGap>
                                        <Typography variant='body2' component='span' sx={{ fontWeight: isYou ? 700 : 400 }}>
                                            {member.UserName}
                                        </Typography>
                                        {isYou && <Chip size='small' label={globalize.translate('HybridSyncPlayYou')} />}
                                        {member.IsGuest && (
                                            <Chip size='small' variant='outlined' label={globalize.translate('HybridSyncPlayGuest')} />
                                        )}
                                        {member.IsBuffering && (
                                            <Chip size='small' color='info' label={globalize.translate('HybridSyncPlayBuffering')} />
                                        )}
                                    </Stack>
                                }
                                secondary={
                                    <Stack direction='row' spacing={0.5} alignItems='center' flexWrap='wrap' useFlexGap sx={{ mt: 0.5 }}>
                                        <Chip
                                            size='small'
                                            color={statusColor(member.Source?.Status)}
                                            label={sourceLabel(member.Source)}
                                        />
                                        <Typography variant='caption' color='text.secondary'>
                                            {globalize.translate('HybridSyncPlayScore', Math.round(member.Score))}
                                            {member.Metrics ? ` · ${Math.round(member.Metrics.RttMs)} ms RTT` : ''}
                                            {member.Metrics?.PlaybackDiffMs != null ?
                                                ` · Δ ${Math.round(member.Metrics.PlaybackDiffMs)} ms` : ''}
                                        </Typography>
                                    </Stack>
                                }
                            />
                        </ListItem>
                    );
                })}
            </List>
        </>
    );
};

export default MemberList;
