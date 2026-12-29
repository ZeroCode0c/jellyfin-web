/** What a hybrid group watches: what its creator was already watching, or the first file somebody chooses. */
import type { Transport } from '../shared/contracts';
import { hybridApi } from './api';

const TICKS_PER_MS = 10_000;

export interface Watching {
    /** Library item id. */
    item: string;
    positionTicks: number;
}

/** The part of the PlaybackManager needed to know what is being watched. */
export interface PlaybackLike<P extends { isLocalPlayer?: boolean } = { isLocalPlayer?: boolean }> {
    getCurrentPlayer(): P | null | undefined;
    isPlayingVideo(player: P): boolean;
    /** Throws without a player. */
    currentItem(player: P): { Id?: string; Type?: string } | null | undefined;
    currentTime(player: P): number;
}

/** The library video playing in this browser, or null. Live TV has no file a group could share. */
export function getWatching(playback: PlaybackLike): Watching | null {
    const player = playback.getCurrentPlayer();
    if (!player?.isLocalPlayer || !playback.isPlayingVideo(player)) return null;
    const item = playback.currentItem(player);
    if (!item?.Id || item.Type === 'TvChannel' || item.Type === 'Program') return null;
    return { item: item.Id, positionTicks: Math.max(0, Math.round((playback.currentTime(player) || 0) * TICKS_PER_MS)) };
}

const normalizeId = (id: string) => id.replace(/-/g, '').toLowerCase();

/**
 * Brings what the user was watching to the group, unless the group already watches something.
 * Returns whether the group now watches that item, so the user can go on streaming it.
 */
export async function bringToGroup(transport: Transport, watching: Watching): Promise<boolean> {
    const playing = (await hybridApi.getContent(transport) ?? []).filter(c => c.IsPlaying)[0];
    if (playing) return normalizeId(playing.ItemId) === normalizeId(watching.item);
    await hybridApi.setQueue(transport, [ watching.item ], watching.positionTicks);
    return true;
}
