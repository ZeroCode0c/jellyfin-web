import Logout from '@mui/icons-material/Logout';
import OpenInNew from '@mui/icons-material/OpenInNew';
import Pause from '@mui/icons-material/Pause';
import PlayArrow from '@mui/icons-material/PlayArrow';
import SkipNext from '@mui/icons-material/SkipNext';
import SkipPrevious from '@mui/icons-material/SkipPrevious';
import Star from '@mui/icons-material/Star';
import Sync from '@mui/icons-material/Sync';
import VolumeOff from '@mui/icons-material/VolumeOff';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonGroup from '@mui/material/ButtonGroup';
import Chip from '@mui/material/Chip';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Paper from '@mui/material/Paper';
import Slider from '@mui/material/Slider';
import Stack from '@mui/material/Stack';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import React, { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import globalize from 'lib/globalize';

import { buildHandoffUrl } from '../../shared/handoff';
import { buildInviteUrl, createHandoverInvite } from '../../shared/transport/invite';
import {
    type ContentDescriptor,
    type HybridSyncSessionApi,
    type MemberSourceStatus,
    type SourceDeclaration,
    TICKS_PER_MS
} from '../../shared/contracts';
import {
    createAlignmentCapture,
    createSession,
    type HostTransport,
    type PreparedMedia,
    prepareLocalFile,
    probeLocalFile,
    REMUX_ERROR_EVENT,
    spqh1
} from '../deps';
import { hybridApi } from '../api';
import { formatSignedMs, formatTime } from '../format';
import { HtmlVideoSyncPlayer } from '../HtmlVideoSyncPlayer';
import { useGroupSnapshot } from '../useGroupSnapshot';
import { WebMediaLoader } from '../WebMediaLoader';
import InvitePanel from './InvitePanel';
import MemberList from './MemberList';
import SourcePanel, { type ProbeState, type SourceChoice } from './SourcePanel';

const OFFSET_STEPS = [ -1000, -100, 100, 1000 ];

const offsetStepLabel = (step: number) => {
    const sign = step > 0 ? '+' : '−';
    const abs = Math.abs(step);
    return abs >= 1000 ? `${sign}${abs / 1000} s` : `${sign}${abs} ms`;
};

const diffColor = (diff: number) => {
    const abs = Math.abs(diff);
    if (abs < 100) return 'success';
    return abs < 500 ? 'warning' : 'error';
};
const SYNC_ACTION_VISIBLE_MS = 4000;

export interface HybridRoomProps {
    transport: HostTransport;
    /** Server base URL (also used to build invite links). */
    baseUrl: string;
    accessToken: string;
    groupId: string;
    isGuest: boolean;
    autoInvite?: boolean;
    /** Start streaming what the group watches (the user was already watching it from the server). */
    autoStream?: boolean;
    onLeave(): void;
}

const readFileRange = (file: File) => async (offset: number, length: number) => (
    new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
);

const HybridRoom: FC<HybridRoomProps> = ({
    transport, baseUrl, accessToken, groupId, isGuest, autoInvite, autoStream, onLeave
}) => {
    const { state, content, leftReason } = useGroupSnapshot(transport);
    const ownSessionId = transport.getSessionId();

    // The session may have been taken to another group (another tab of this account: the web
    // client keeps one session per device). The server then sends that other group's state,
    // which is not this room's: say the group was lost instead of showing somebody else's.
    const takenAway = !!state && state.GroupId !== groupId;
    const lostGroup = leftReason !== null || takenAway;

    const [ video, setVideo ] = useState<HTMLVideoElement | null>(null);
    const [ player, setPlayer ] = useState<HtmlVideoSyncPlayer | null>(null);
    const [ choice, setChoice ] = useState<SourceChoice | null>(autoStream ? { kind: 'Stream' } : null);
    const [ probe, setProbe ] = useState<ProbeState>({ status: 'idle' });
    const [ session, setSession ] = useState<HybridSyncSessionApi | null>(null);
    const [ ownSource, setOwnSource ] = useState<MemberSourceStatus | null>(null);
    const [ diff, setDiff ] = useState<number | null>(null);
    const [ syncAction, setSyncAction ] = useState<{ text: string; at: number } | null>(null);
    const [ error, setError ] = useState<string | null>(null);
    /** Why the room is on the server's stream although a local file was picked. */
    const [ fellBack, setFellBack ] = useState<string | null>(null);
    const [ positionMs, setPositionMs ] = useState(0);
    const [ isPlaying, setIsPlaying ] = useState(false);
    const [ muted, setMuted ] = useState(false);
    const [ seekPreview, setSeekPreview ] = useState<number | null>(null);
    const [ manualOffsetMs, setManualOffsetMs ] = useState(0);
    const [ now, setNow ] = useState(Date.now());

    const choiceRef = useRef<SourceChoice | null>(null);
    choiceRef.current = choice;
    const preparedRef = useRef<{ file: File; media: Promise<PreparedMedia> } | null>(null);
    const batteryRef = useRef<boolean | null>(null);

    const playing: ContentDescriptor | null = useMemo(
        () => content.filter(c => c.IsPlaying)[0] ?? null, [ content ]);
    // The server can only serve what the library holds: a member's own file is nobody else's to
    // stream, so there is nothing to fall back to for it.
    const canStream = !isGuest && !!playing && !playing.IsLocalFile;

    // Source status from the snapshot when no SourceStatus update has arrived yet.
    const memberSource = useMemo(() => {
        const me = state?.Members.filter(m => m.SessionId === ownSessionId)[0];
        return me?.Source ?? null;
    }, [ state, ownSessionId ]);
    // A status of another item is stale: the group moved on (another item, or this session was
    // taken to another group). Showing it would claim a verdict the server no longer holds, and
    // its scale and offset would place playback wrong, so only the one of what is playing counts.
    const forPlaying = (source: MemberSourceStatus | null) => (
        source && playing && !takenAway && source.PlaylistItemId === playing.PlaylistItemId ? source : null
    );
    const effectiveSource = forPlaying(ownSource) ?? forPlaying(memberSource);

    // ---- remux failures (web-media gives up after repeated chunk errors) ----
    useEffect(() => {
        if (!video) return;
        const onRemuxError = () => setError(globalize.translate('HybridSyncPlayRemuxError'));
        video.addEventListener(REMUX_ERROR_EVENT, onRemuxError);
        return () => video.removeEventListener(REMUX_ERROR_EVENT, onRemuxError);
    }, [ video ]);

    // ---- player over the <video> element ----
    useEffect(() => {
        if (!video) return;
        const p = new HtmlVideoSyncPlayer(video);
        const offMuted = p.onMutedByAutoplay(setMuted);
        const update = () => {
            setPositionMs(video.currentTime * 1000);
            setIsPlaying(!video.paused && !video.ended);
        };
        const events = [ 'timeupdate', 'play', 'pause', 'seeked', 'ended', 'emptied' ];
        events.forEach(e => {
            video.addEventListener(e, update);
        });
        const onVolume = () => setMuted(video.muted);
        video.addEventListener('volumechange', onVolume);
        setPlayer(p);
        return () => {
            events.forEach(e => {
                video.removeEventListener(e, update);
            });
            video.removeEventListener('volumechange', onVolume);
            offMuted();
            p.dispose();
            setPlayer(null);
        };
    }, [ video ]);

    // ---- battery hint for the leader score ----
    useEffect(() => {
        const nav = navigator as Navigator & { getBattery?: () => Promise<{ charging: boolean }> };
        nav.getBattery?.()
            .then(b => { batteryRef.current = !b.charging; })
            .catch(() => undefined);
    }, []);

    // ---- clock for the transient sync action label ----
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);

    // ---- dispose the prepared local media on unmount ----
    useEffect(() => () => {
        const prepared = preparedRef.current;
        preparedRef.current = null;
        prepared?.media.then(m => m.dispose()).catch(() => undefined);
    }, []);

    const getLocalMedia = useCallback(async () => {
        const current = choiceRef.current;
        if (current?.kind !== 'Local') return null;
        if (preparedRef.current?.file !== current.file) {
            const previous = preparedRef.current;
            previous?.media.then(m => m.dispose()).catch(() => undefined);
            preparedRef.current = { file: current.file, media: prepareLocalFile(current.file, current.report) };
        }
        return preparedRef.current.media;
    }, []);

    const resolveSource = useCallback(async (item: ContentDescriptor): Promise<SourceDeclaration> => {
        const current = choiceRef.current;
        if (!current || current.kind === 'Stream') {
            return { PlaylistItemId: item.PlaylistItemId, Kind: 'Stream' };
        }
        const { file, report } = current;
        // The last rung of the ladder, and the only place that can take it: this is where the
        // member tells the server what it is playing from. A file this browser cannot decode is
        // not a source to declare — the room goes on with the server's stream when the library
        // holds the item, and says plainly that it cannot when the item is a member's own file,
        // which nobody can stream.
        if (report.playable === 'unsupported') {
            if (isGuest || item.IsLocalFile) throw new Error(report.reason ?? 'This browser cannot play the selected file');
            setFellBack(report.reason ?? null);
            setChoice({ kind: 'Stream' });
            return { PlaylistItemId: item.PlaylistItemId, Kind: 'Stream' };
        }
        const quickHash = await spqh1(readFileRange(file), file.size);
        return {
            PlaylistItemId: item.PlaylistItemId,
            Kind: 'Local',
            QuickHash: quickHash,
            FileSizeBytes: file.size,
            DurationTicks: report.durationMs ? Math.round(report.durationMs * TICKS_PER_MS) : null,
            FileName: file.name
        };
    }, [ isGuest ]);

    // ---- the sync session: (re)started whenever the source choice changes ----
    useEffect(() => {
        if (!player || !video || !choice) return;
        let disposed = false;
        const loader = new WebMediaLoader({ video, baseUrl, accessToken, getLocalMedia });
        const capture = choice.kind === 'Local' ? createAlignmentCapture(choice.file, video) : undefined;
        const s = createSession({
            transport,
            player,
            mediaLoader: loader,
            clientKind: 'Browser',
            resolveSource,
            captureAlignment: capture,
            onBattery: () => batteryRef.current,
            logger: console
        });
        const offs = [
            s.on('diff', d => setDiff(d)),
            s.on('syncAction', text => setSyncAction({ text, at: Date.now() })),
            s.on('source', src => {
                if (!src.SessionId || src.SessionId === transport.getSessionId()) setOwnSource(src);
            }),
            s.on('error', err => setError(err.message))
        ];
        setSession(s);
        setError(null);
        s.start().catch(err => {
            if (!disposed) setError(String(err?.message ?? err));
        });
        return () => {
            disposed = true;
            offs.forEach(off => {
                off();
            });
            s.stop().catch(() => undefined);
            setSession(null);
            setDiff(null);
        };
    }, [ player, video, choice, transport, baseUrl, accessToken, getLocalMedia, resolveSource ]);

    // ---- user actions ----
    const onPickFile = useCallback((file: File) => {
        setProbe({ status: 'probing', fileName: file.name });
        probeLocalFile(file)
            .then(report => {
                setProbe({ status: 'idle' });
                setOwnSource(null);
                // The browser can do nothing with this file. When the library holds the same item
                // the room carries on with the server's stream instead of stopping at a verdict;
                // when it does not (a member's own file), saying so plainly is all that is left.
                if (report.playable === 'unsupported' && canStream) {
                    setFellBack(report.reason ?? null);
                    setChoice({ kind: 'Stream' });
                    return;
                }
                setFellBack(null);
                setChoice({ kind: 'Local', file, report });
            })
            .catch(err => setProbe({ status: 'error', fileName: file.name, message: String(err?.message ?? err) }));
    }, [ canStream ]);

    // ---- the first file chosen is what the group watches ----
    const watchFile = useCallback(async (replace: boolean) => {
        if (choice?.kind !== 'Local' || choice.report.playable === 'unsupported') return;
        const { file, report } = choice;
        try {
            await hybridApi.watchLocalFile(transport, {
                QuickHash: await spqh1(readFileRange(file), file.size),
                FileSizeBytes: file.size,
                FileName: file.name,
                DurationTicks: report.durationMs ? Math.round(report.durationMs * TICKS_PER_MS) : null,
                Replace: replace
            });
        } catch (err) {
            setError(String((err as Error)?.message ?? err));
        }
    }, [ choice, transport ]);

    useEffect(() => {
        void watchFile(false);
    }, [ watchFile ]);

    const onWatchFile = useCallback(() => {
        void watchFile(true);
    }, [ watchFile ]);

    const onUseStream = useCallback(() => {
        setOwnSource(null);
        setChoice({ kind: 'Stream' });
    }, []);

    const run = useCallback((action: (s: HybridSyncSessionApi) => Promise<void>) => {
        if (!session) return;
        action(session).catch(err => setError(String(err?.message ?? err)));
    }, [ session ]);

    const onPlayPause = useCallback(() => run(s => (isPlaying ? s.requestPause() : s.requestUnpause())), [ run, isPlaying ]);

    const scale = effectiveSource?.Scale || 1;
    const offsetMs = (effectiveSource?.OffsetTicks ?? 0) / TICKS_PER_MS;
    const contentPositionMs = positionMs * scale + offsetMs;
    const durationMs = playing?.RunTimeTicks ? playing.RunTimeTicks / TICKS_PER_MS : (player?.getDurationMs() ?? 0);

    const onSeekCommit = useCallback((_e: unknown, value: number | number[]) => {
        const target = Array.isArray(value) ? value[0] : value;
        setSeekPreview(null);
        run(s => s.requestSeek(target));
    }, [ run ]);

    const onOffset = useCallback((step: number) => {
        const next = manualOffsetMs + step;
        setManualOffsetMs(next);
        run(s => s.setManualOffsetMs(next));
    }, [ manualOffsetMs, run ]);

    /*
     * Where the mpv client picks this session up.
     *
     * Nobody should have to type credentials into a second player: the browser is already logged
     * in, so the room asks the server for a handover invite — single use, ten minutes — and the
     * link carries that. Redeeming it gives the client a session as *this same user*, so it can
     * ask the server where it keeps the file, which a guest token cannot do.
     *
     * The link carries no path. This page cannot know where anybody keeps their copy, and has no
     * business knowing: the client asks at startup, suggesting the server's own path.
     *
     * Not offered to a guest, who has no account to hand over.
     */
    const [ handingOver, setHandingOver ] = useState(false);
    const onWatchInMpv = useCallback(async () => {
        if (!playing || isGuest) return;
        setHandingOver(true);
        try {
            const invite = await createHandoverInvite(transport, groupId);
            window.location.href = buildHandoffUrl({
                inviteUrl: buildInviteUrl(baseUrl, invite.Token, invite.JoinPath),
                itemId: playing.ItemId,
                handover: true
            });
        } catch (err) {
            console.error('[SyncPlay] handing the group over to mpv failed', err);
        } finally {
            setHandingOver(false);
        }
    }, [ baseUrl, groupId, isGuest, playing, transport ]);

    const onUnmute = useCallback(() => {
        if (video) video.muted = false;
    }, [ video ]);

    const leader = state?.Leader;
    const isLeader = !!leader && !!ownSessionId && leader.SessionId === ownSessionId;
    const playlistIndex = playing ? content.indexOf(playing) : -1;
    const showSyncAction = syncAction && now - syncAction.at < SYNC_ACTION_VISIBLE_MS;
    let leaderLabel = globalize.translate('HybridSyncPlayNoLeader');
    if (isLeader) leaderLabel = globalize.translate('HybridSyncPlayYouAreLeader');
    else if (leader?.UserName) leaderLabel = globalize.translate('HybridSyncPlayLeaderIs', leader.UserName);

    return (
        <Box sx={{ display: 'flex', flexDirection: { xs: 'column', md: 'row' }, gap: 2, p: { xs: 1, md: 2 }, minHeight: '100vh', bgcolor: 'background.default' }}>
            <Stack spacing={1} sx={{ flex: 1, minWidth: 0 }}>
                <Box sx={{ position: 'relative', bgcolor: '#000', borderRadius: 1, overflow: 'hidden' }}>
                    {/* captions are out of scope: guests bring their own files */}
                    {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                    <video
                        ref={setVideo}
                        playsInline
                        preload='auto'
                        style={{ display: 'block', width: '100%', maxHeight: '75vh', minHeight: 200, background: '#000' }}
                    />
                    {/* overlay: leader badge, live diff, last sync action */}
                    <Stack
                        direction='row'
                        spacing={1}
                        flexWrap='wrap'
                        useFlexGap
                        sx={{ position: 'absolute', top: 8, left: 8, right: 8, pointerEvents: 'none' }}
                    >
                        <Chip
                            icon={<Star />}
                            color={isLeader ? 'warning' : 'default'}
                            label={leaderLabel}
                            sx={{ bgcolor: isLeader ? undefined : 'rgba(0,0,0,0.6)' }}
                        />
                        {state && (
                            <Chip
                                label={globalize.translate(`HybridSyncPlayState${state.State}`)}
                                sx={{ bgcolor: 'rgba(0,0,0,0.6)' }}
                            />
                        )}
                        {diff !== null && !isLeader && (
                            <Chip
                                label={globalize.translate('HybridSyncPlayDiff', formatSignedMs(diff))}
                                color={diffColor(diff)}
                            />
                        )}
                        {showSyncAction && (
                            <Chip icon={<Sync />} label={globalize.translate('HybridSyncPlaySyncAction', syncAction.text)} color='info' />
                        )}
                    </Stack>
                    {muted && (
                        <Button
                            variant='contained'
                            startIcon={<VolumeOff />}
                            onClick={onUnmute}
                            sx={{ position: 'absolute', bottom: 12, right: 12 }}
                        >
                            {globalize.translate('HybridSyncPlayUnmute')}
                        </Button>
                    )}
                </Box>

                {/* group playback controls */}
                <Paper sx={{ p: 1 }}>
                    <Stack direction='row' spacing={1} alignItems='center'>
                        <IconButton
                            onClick={() => run(s => s.requestPrevious())}
                            disabled={!session || playlistIndex <= 0}
                            aria-label={globalize.translate('HybridSyncPlayPrevious')}
                        >
                            <SkipPrevious />
                        </IconButton>
                        <IconButton
                            onClick={onPlayPause}
                            disabled={!session || !playing}
                            aria-label={globalize.translate(isPlaying ? 'HybridSyncPlayPause' : 'HybridSyncPlayPlay')}
                        >
                            {isPlaying ? <Pause /> : <PlayArrow />}
                        </IconButton>
                        <IconButton
                            onClick={() => run(s => s.requestNext())}
                            disabled={!session || playlistIndex < 0 || playlistIndex >= content.length - 1}
                            aria-label={globalize.translate('HybridSyncPlayNext')}
                        >
                            <SkipNext />
                        </IconButton>
                        <Typography variant='caption' sx={{ minWidth: 48, textAlign: 'right' }}>
                            {formatTime(seekPreview ?? contentPositionMs)}
                        </Typography>
                        <Slider
                            size='small'
                            min={0}
                            max={Math.max(1, durationMs)}
                            value={Math.min(Math.max(0, seekPreview ?? contentPositionMs), Math.max(1, durationMs))}
                            disabled={!session || !durationMs}
                            onChange={(_e, v) => setSeekPreview(Array.isArray(v) ? v[0] : v)}
                            onChangeCommitted={onSeekCommit}
                            aria-label='seek'
                            sx={{ mx: 1 }}
                        />
                        <Typography variant='caption' sx={{ minWidth: 48 }}>{formatTime(durationMs)}</Typography>
                    </Stack>
                    <Stack direction='row' spacing={1} alignItems='center' flexWrap='wrap' useFlexGap sx={{ px: 1 }}>
                        <Typography variant='body2' sx={{ flexGrow: 1 }} noWrap>
                            {playing?.Name ?? globalize.translate('HybridSyncPlayNothingPlaying')}
                        </Typography>
                        {!isGuest && <Tooltip title={globalize.translate('HybridSyncPlayWatchInMpvHelp')}>
                            <span>
                                <Button
                                    size='small'
                                    variant='outlined'
                                    startIcon={<OpenInNew />}
                                    disabled={!playing || handingOver}
                                    onClick={onWatchInMpv}
                                >
                                    {globalize.translate('HybridSyncPlayWatchInMpv')}
                                </Button>
                            </span>
                        </Tooltip>}
                        <Tooltip title={globalize.translate('HybridSyncPlayManualOffsetHelp')}>
                            <Typography variant='caption'>
                                {globalize.translate('HybridSyncPlayManualOffset', formatSignedMs(manualOffsetMs))}
                            </Typography>
                        </Tooltip>
                        <ButtonGroup size='small' variant='outlined' disabled={!session || !playing}>
                            {OFFSET_STEPS.map(step => (
                                <Button key={step} onClick={() => onOffset(step)}>
                                    {offsetStepLabel(step)}
                                </Button>
                            ))}
                        </ButtonGroup>
                    </Stack>
                </Paper>

                {error && <Alert severity='error' onClose={() => setError(null)}>{error}</Alert>}
                {fellBack && (
                    <Alert severity='info' onClose={() => setFellBack(null)}>
                        {globalize.translate('HybridSyncPlayFellBackToStream', fellBack)}
                    </Alert>
                )}
                {lostGroup && (
                    <Alert
                        severity='warning'
                        action={<Button color='inherit' size='small' onClick={onLeave}>{globalize.translate('HybridSyncPlayLeave')}</Button>}
                    >
                        {globalize.translate('HybridSyncPlayLeftGroupHint')}
                    </Alert>
                )}
            </Stack>

            <Paper sx={{ width: { xs: '100%', md: 360 }, flexShrink: 0, alignSelf: 'flex-start', overflow: 'hidden' }}>
                <Stack direction='row' alignItems='center' sx={{ px: 2, pt: 1.5 }}>
                    <Typography variant='h6' sx={{ flexGrow: 1 }}>{globalize.translate('HybridSyncPlayTitle')}</Typography>
                    <Tooltip title={globalize.translate('HybridSyncPlayLeave')}>
                        <IconButton onClick={onLeave} aria-label={globalize.translate('HybridSyncPlayLeave')}>
                            <Logout />
                        </IconButton>
                    </Tooltip>
                </Stack>
                {isGuest && (
                    <Typography variant='caption' color='text.secondary' sx={{ display: 'block', px: 2 }}>
                        {globalize.translate('HybridSyncPlayGuestNotice')}
                    </Typography>
                )}
                <MemberList state={state} ownSessionId={ownSessionId} />
                <Divider />
                <SourcePanel
                    canStream={canStream}
                    choice={choice}
                    probe={probe}
                    playing={playing}
                    ownSource={effectiveSource}
                    onPickFile={onPickFile}
                    onUseStream={onUseStream}
                    onWatchFile={isGuest ? undefined : onWatchFile}
                />
                {!isGuest && (
                    <>
                        <Divider />
                        <InvitePanel
                            transport={transport}
                            serverAddress={baseUrl}
                            groupId={groupId}
                            memberCount={state?.Members.length ?? 0}
                            initiallyOpen={autoInvite}
                            itemId={playing?.ItemId ?? null}
                        />
                    </>
                )}
            </Paper>
        </Box>
    );
};

export default HybridRoom;
