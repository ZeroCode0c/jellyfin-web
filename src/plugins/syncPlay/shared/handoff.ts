/**
 * The link a room hands to the mpv client.
 *
 * A page cannot hand a player a file — it does not know where anybody keeps their copy, and has
 * no business knowing. What it can hand over is what the *server* knows: which group to join and
 * which item is being watched. The client then asks the server where it keeps that item, offers
 * that path as a suggestion, and lets whoever is sitting there use any other copy instead.
 *
 * This side writes these links; syncplay-mpv's src/handoff.ts reads them. Neither imports the
 * other: that client loads shared code only through its core module, by design. What keeps the
 * two in step is a literal link, spelled out identically in the tests on both sides — if either
 * changes the shape, the other's test fails.
 */

/** Registered with the desktop as `x-scheme-handler/syncplay-mpv`. */
export const URL_SCHEME = 'syncplay-mpv';

export interface Handoff {
    /** An invite link, for somebody joining as an ephemeral guest. */
    inviteUrl?: string;
    /** A group on a server the client is already logged in to. */
    groupId?: string;
    /** The item the group is watching, so the client can ask the server where it keeps it. */
    itemId?: string;
    /** Display name for a guest. */
    name?: string;
}

export function buildHandoffUrl(handoff: Handoff): string {
    const q = new URLSearchParams();
    if (handoff.inviteUrl) q.set('invite', handoff.inviteUrl);
    if (handoff.groupId) q.set('group', handoff.groupId);
    if (handoff.itemId) q.set('item', handoff.itemId);
    if (handoff.name) q.set('name', handoff.name);
    return `${URL_SCHEME}://join?${q.toString()}`;
}
