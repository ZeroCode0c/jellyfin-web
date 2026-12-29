import { describe, expect, it } from 'vitest';

import { buildHandoffUrl } from './handoff';

/*
 * These literals are the contract with the mpv client that reads the links. The same strings
 * appear in syncplay-mpv's test/handoff.test.ts; if either side drifts, one of the two suites
 * fails, which is why they are spelled out rather than generated.
 */
const GROUP_LINK = 'syncplay-mpv://join?server=https%3A%2F%2Fmedia.example&group=g-1&item=i-9';
const INVITE_LINK = 'syncplay-mpv://join?server=https%3A%2F%2Fmedia.example&invite=https%3A%2F%2Fmedia.example%2Fweb%2F%23%2Fsyncplay%2Fjoin%3Finvite%3Dabc&item=i-9&name=Ana&handover=1';

describe('the link that hands a room over to mpv', () => {
    it('names the group and the item being watched', () => {
        expect(buildHandoffUrl({ server: 'https://media.example', groupId: 'g-1', itemId: 'i-9' })).toBe(GROUP_LINK);
    });

    it('carries an invite link whole, its own query and fragment included', () => {
        expect(buildHandoffUrl({
            server: 'https://media.example',
            inviteUrl: 'https://media.example/web/#/syncplay/join?invite=abc',
            itemId: 'i-9',
            name: 'Ana',
            handover: true
        })).toBe(INVITE_LINK);
    });

    it('leaves out what it does not know', () => {
        expect(buildHandoffUrl({ groupId: 'g-1' })).toBe('syncplay-mpv://join?group=g-1');
    });
});
