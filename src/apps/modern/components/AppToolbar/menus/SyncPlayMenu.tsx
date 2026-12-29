import { SyncPlayUserAccessType } from '@jellyfin/sdk/lib/generated-client/models/sync-play-user-access-type';
import type { ApiClient } from 'jellyfin-apiclient';
import ConnectedTv from '@mui/icons-material/ConnectedTv';
import GroupAdd from '@mui/icons-material/GroupAdd';
import PersonAdd from '@mui/icons-material/PersonAdd';
import PersonOff from '@mui/icons-material/PersonOff';
import PersonRemove from '@mui/icons-material/PersonRemove';
import PlayCircle from '@mui/icons-material/PlayCircle';
import Share from '@mui/icons-material/Share';
import StopCircle from '@mui/icons-material/StopCircle';
import Tune from '@mui/icons-material/Tune';
import Divider from '@mui/material/Divider';
import ListItem from '@mui/material/ListItem';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import ListSubheader from '@mui/material/ListSubheader';
import Menu, { MenuProps } from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import React, { FC, useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import SyncPlayGroupListItem from 'apps/modern/features/syncPlay/components/SyncPlayGroupListItem';
import { useCreateSyncPlayGroup } from 'apps/modern/features/syncPlay/hooks/api/useCreateSyncPlayGroup';
import { useJoinSyncPlayGroup } from 'apps/modern/features/syncPlay/hooks/api/useJoinSyncPlayGroup';
import { useLeaveSyncPlayGroup } from 'apps/modern/features/syncPlay/hooks/api/useLeaveSyncPlayGroup';
import { useSyncPlayGroups } from 'apps/modern/features/syncPlay/hooks/api/useSyncPlayGroups';
import { useSyncPlay } from 'apps/modern/features/syncPlay/hooks/useSyncPlay';
import { playbackManager } from 'components/playback/playbackmanager';
import { useApi } from 'hooks/useApi';
import globalize from 'lib/globalize';
import { ServerConnections } from 'lib/jellyfin-apiclient';
import { hybridPlayerPath, isHybridGroup } from 'plugins/syncPlay/hybrid/links';
import { getWatching } from 'plugins/syncPlay/hybrid/watch';

export const ID = 'app-sync-play-menu';

interface SyncPlayMenuProps extends MenuProps {
    onMenuClose: () => void
}

const SyncPlayMenu: FC<SyncPlayMenuProps> = ({
    anchorEl,
    open,
    onMenuClose
}) => {
    const { serverId, user } = useApi();
    const navigate = useNavigate();
    const {
        isActive: isSyncPlayEnabled,
        currentGroup,
        syncPlay
    } = useSyncPlay();
    const { data: groups } = useSyncPlayGroups();

    const createSyncPlayGroup = useCreateSyncPlayGroup();
    const joinSyncPlayGroup = useJoinSyncPlayGroup();
    const leaveSyncPlayGroup = useLeaveSyncPlayGroup();

    // TODO: SyncPlay uses an internal instance of the ApiClient that needs migrated to the SDK (or removed)
    const [ apiClient, setApiClient ] = useState<ApiClient | undefined>();
    useEffect(() => {
        setApiClient(serverId ? ServerConnections.getApiClient(serverId) : undefined);
    }, [serverId]);

    const onGroupAddClick = useCallback(() => {
        createSyncPlayGroup.mutate({
            newGroupRequestDto: {
                GroupName: globalize.translate('SyncPlayGroupDefaultTitle', user?.Name ?? '')
            }
        }, {
            onSettled: onMenuClose
        });
    }, [ createSyncPlayGroup, onMenuClose, user ]);

    const onGroupLeaveClick = useCallback(() => {
        leaveSyncPlayGroup.mutate(undefined, {
            onSettled: onMenuClose
        });
    }, [ leaveSyncPlayGroup, onMenuClose ]);

    const onGroupJoinClick = useCallback((GroupId: string) => {
        joinSyncPlayGroup.mutate({
            joinGroupRequestDto: {
                GroupId
            }
        }, {
            onSettled: onMenuClose
        });
    }, [ joinSyncPlayGroup, onMenuClose ]);

    const openHybrid = useCallback((params?: Parameters<typeof hybridPlayerPath>[0]) => {
        onMenuClose();
        // Opened while watching something: that is what the group is going to watch.
        navigate(hybridPlayerPath({ ...params, ...getWatching(playbackManager) }));
    }, [ navigate, onMenuClose ]);

    const openHybridPlayerItem = (
        <MenuItem
            key='sync-play-open-hybrid'
            onClick={() => openHybrid()}
        >
            <ListItemIcon>
                <ConnectedTv />
            </ListItemIcon>
            <ListItemText primary={globalize.translate('HybridSyncPlayOpenPlayer')} />
        </MenuItem>
    );

    const onGroupSettingsClick = useCallback(async () => {
        if (!syncPlay) return;

        // TODO: Rewrite settings UI
        const SyncPlaySettingsEditor = (await import('../../../../../plugins/syncPlay/ui/settings/SettingsEditor')).default;
        new SyncPlaySettingsEditor(
            ServerConnections.getApiClient(serverId),
            syncPlay.Manager.getTimeSyncCore(),
            {
                groupInfo: currentGroup
            })
            .embed()
            .catch(err => {
                if (err) {
                    console.error('[SyncPlayMenu] Error creating SyncPlay settings editor', err);
                }
            });

        onMenuClose();
    }, [ serverId, currentGroup, onMenuClose, syncPlay ]);

    const onStartGroupPlaybackClick = useCallback(() => {
        if (apiClient) {
            syncPlay?.Manager.resumeGroupPlayback(apiClient);
            onMenuClose();
        }
    }, [ apiClient, onMenuClose, syncPlay ]);

    const onStopGroupPlaybackClick = useCallback(() => {
        if (apiClient) {
            syncPlay?.Manager.haltGroupPlayback(apiClient);
            onMenuClose();
        }
    }, [ apiClient, onMenuClose, syncPlay ]);

    const menuItems = [];
    if (isSyncPlayEnabled) {
        if (!syncPlay?.Manager.isPlaylistEmpty() && !syncPlay?.Manager.isPlaybackActive()) {
            menuItems.push(
                <MenuItem
                    key='sync-play-start-playback'
                    onClick={onStartGroupPlaybackClick}
                >
                    <ListItemIcon>
                        <PlayCircle />
                    </ListItemIcon>
                    <ListItemText primary={globalize.translate('LabelSyncPlayResumePlayback')} />
                </MenuItem>
            );
        } else if (syncPlay?.Manager.isPlaybackActive()) {
            menuItems.push(
                <MenuItem
                    key='sync-play-stop-playback'
                    onClick={onStopGroupPlaybackClick}
                >
                    <ListItemIcon>
                        <StopCircle />
                    </ListItemIcon>
                    <ListItemText primary={globalize.translate('LabelSyncPlayHaltPlayback')} />
                </MenuItem>
            );
        }

        menuItems.push(
            <MenuItem
                key='sync-play-settings'
                onClick={onGroupSettingsClick}
            >
                <ListItemIcon>
                    <Tune />
                </ListItemIcon>
                <ListItemText
                    primary={globalize.translate('Settings')}
                />
            </MenuItem>
        );

        menuItems.push(openHybridPlayerItem);
    } else if (!groups?.length && user?.Policy?.SyncPlayAccess !== SyncPlayUserAccessType.CreateAndJoinGroups) {
        menuItems.push(
            <MenuItem key='sync-play-unavailable' disabled>
                <ListItemIcon>
                    <PersonOff />
                </ListItemIcon>
                <ListItemText primary={globalize.translate('LabelSyncPlayNoGroups')} />
            </MenuItem>
        );
    } else {
        if (groups && groups.length > 0) {
            groups.forEach(group => {
                const isHybrid = isHybridGroup(group);
                menuItems.push(
                    <ListItem key={group.GroupId}>
                        <SyncPlayGroupListItem
                            group={group}
                            isHybrid={isHybrid}
                            button={isHybrid ? {
                                // Hybrid groups are played in the standalone hybrid player
                                onClick: () => group.GroupId && openHybrid({ groupId: group.GroupId }),
                                tooltip: globalize.translate('HybridSyncPlayJoinGroup'),
                                Icon: ConnectedTv
                            } : {
                                onClick: () => group.GroupId && onGroupJoinClick(group.GroupId),
                                tooltip: globalize.translate('LabelSyncPlayJoinGroup'),
                                Icon: PersonAdd
                            }}
                        />
                    </ListItem>
                );
                if (isHybrid && group.GroupId) {
                    menuItems.push(
                        <MenuItem
                            key={`sync-play-invite-${group.GroupId}`}
                            onClick={() => openHybrid({ groupId: group.GroupId, invite: true })}
                        >
                            <ListItemIcon>
                                <Share />
                            </ListItemIcon>
                            <ListItemText primary={globalize.translate('HybridSyncPlayInviteGuestFor', group.GroupName ?? '')} />
                        </MenuItem>
                    );
                }
            });

            menuItems.push(
                <Divider key='sync-play-groups-divider' />
            );
        }

        if (user?.Policy?.SyncPlayAccess === SyncPlayUserAccessType.CreateAndJoinGroups) {
            menuItems.push(
                <MenuItem
                    key='sync-play-new-group'
                    onClick={onGroupAddClick}
                >
                    <ListItemIcon>
                        <GroupAdd />
                    </ListItemIcon>
                    <ListItemText primary={globalize.translate('LabelSyncPlayNewGroupDescription')} />
                </MenuItem>
            );
            menuItems.push(
                <MenuItem
                    key='sync-play-new-hybrid-group'
                    onClick={() => openHybrid({ create: true })}
                >
                    <ListItemIcon>
                        <GroupAdd />
                    </ListItemIcon>
                    <ListItemText
                        primary={globalize.translate('HybridSyncPlayNewGroup')}
                        secondary={globalize.translate('HybridSyncPlayNewGroupDescription')}
                        slotProps={{ secondary: { sx: { whiteSpace: 'normal', maxWidth: 280 } } }}
                    />
                </MenuItem>
            );
        }

        menuItems.push(openHybridPlayerItem);
    }

    const MenuListProps = isSyncPlayEnabled ? {
        'aria-labelledby': 'sync-play-active-subheader',
        subheader: (
            <>
                <ListSubheader
                    id='sync-play-active-subheader'
                    component='div'
                    sx={{ marginY: 1.75 }}
                >
                    <SyncPlayGroupListItem
                        group={currentGroup!}
                        button={{
                            onClick: onGroupLeaveClick,
                            tooltip: globalize.translate('LabelSyncPlayLeaveGroup'),
                            Icon: PersonRemove
                        }}
                    />
                </ListSubheader>
                <Divider />
            </>
        )
    } : undefined;

    return (
        <Menu
            anchorEl={anchorEl}
            anchorOrigin={{
                vertical: 'bottom',
                horizontal: 'right'
            }}
            transformOrigin={{
                vertical: 'top',
                horizontal: 'right'
            }}
            id={ID}
            keepMounted
            open={open}
            onClose={onMenuClose}
            slotProps={{
                list: MenuListProps
            }}
        >
            {menuItems}
        </Menu>
    );
};

export default SyncPlayMenu;
