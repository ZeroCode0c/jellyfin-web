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
    /** The server this room is on, so the client can name a missing login exactly. */
    server?: string;
    /** An invite link, for somebody joining as an ephemeral guest. */
    inviteUrl?: string;
    /** A group on a server the client is already logged in to. */
    groupId?: string;
    /** The item the group is watching, so the client can ask the server where it keeps it. */
    itemId?: string;
    /** Display name for a guest. */
    name?: string;
    /**
     * True when the invite is a handover to another device of the same user. The client then
     * knows not to ask how to be named: the server uses the account the invite was made from.
     */
    handover?: boolean;
}

export function buildHandoffUrl(handoff: Handoff): string {
    const q = new URLSearchParams();
    if (handoff.server) q.set('server', handoff.server);
    if (handoff.inviteUrl) q.set('invite', handoff.inviteUrl);
    if (handoff.groupId) q.set('group', handoff.groupId);
    if (handoff.itemId) q.set('item', handoff.itemId);
    if (handoff.name) q.set('name', handoff.name);
    if (handoff.handover) q.set('handover', '1');
    return `${URL_SCHEME}://join?${q.toString()}`;
}
