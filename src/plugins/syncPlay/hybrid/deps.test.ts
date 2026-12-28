/* eslint-disable sonarjs/no-clear-text-protocols -- LAN servers commonly use plain http */
import { describe, expect, it } from 'vitest';

import { parseInviteUrl, spqh1 } from './deps';
import { buildInviteUrl } from './links';

// Exercises the adapter surface; stays valid when deps.ts re-exports the real web-core modules.
describe('deps adapter', () => {
    const fileOf = (size: number) => {
        const bytes = new Uint8Array(size);
        for (let i = 0; i < size; i++) bytes[i] = i % 251;
        return (offset: number, length: number) => Promise.resolve(bytes.subarray(offset, offset + length));
    };

    it.each([
        [ 200000, 'e19d5212c9812cd6' ],
        [ 100000, 'e59c5111c783a536' ],
        [ 1000, '080f0a0f16111b82' ]
    ])('spqh1 test vector size %i', async (size, hash) => {
        expect(await spqh1(fileOf(size), size)).toBe(hash);
    });

    it('parseInviteUrl understands the links built by the UI', () => {
        for (const server of [ 'https://h', 'https://h/base', 'http://10.0.0.1:8096' ]) {
            const url = buildInviteUrl(server, { Token: 'abc_DEF-1', JoinPath: 'web/#/syncplay/join?invite=abc_DEF-1' });
            expect(parseInviteUrl(url)).toEqual({ baseUrl: server, token: 'abc_DEF-1' });
        }
    });
});
/* eslint-enable sonarjs/no-clear-text-protocols */
