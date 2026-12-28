import { describe, expect, it } from 'vitest';

import type { ContentDescriptor } from '../shared/contracts';
import { buildAuthHeader } from '../shared/transport/http';
import { appDeviceInfo, authorizationHeader, guestDeviceId, hybridDeviceId, libraryItemLabel } from './api';
import { describeCompatibility } from './compat';
import type { LocalFileReport } from './deps';
import { formatSignedMs, formatTime } from './format';
import { buildStreamUrl } from './WebMediaLoader';

const content = (runMs: number): ContentDescriptor => ({
    PlaylistItemId: 'p', ItemId: 'i', Name: 'Movie', RunTimeTicks: runMs * 10_000, IsPlaying: true
});
const report = (durationMs: number | null, playable: LocalFileReport['playable'] = 'native'): LocalFileReport => ({
    container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', durationMs, playable,
    tracks: [], videoTrack: null, audioTrack: null, mimeType: 'video/mp4', probedWith: 'sniffer'
} as LocalFileReport);

describe('describeCompatibility', () => {
    const keys = (r: LocalFileReport, c: ContentDescriptor | null) => describeCompatibility(r, c).map(m => m.key);

    it('reports playability', () => {
        expect(keys(report(null), null)).toEqual([ 'HybridSyncPlayPlayableNative' ]);
        expect(keys(report(null, 'remux'), null)).toEqual([ 'HybridSyncPlayPlayableRemux' ]);
        expect(keys(report(null, 'remux-audio'), null)).toEqual([ 'HybridSyncPlayPlayableRemuxAudio' ]);
        const unsupported = describeCompatibility({ ...report(null, 'unsupported'), reason: 'HEVC' }, null);
        expect(unsupported[0]).toMatchObject({ severity: 'error', args: [ 'HEVC' ] });
    });

    it('accepts durations within max(2%, 10 s)', () => {
        expect(keys(report(7_200_000 + 140_000), content(7_200_000))).toContain('HybridSyncPlayDurationMatches');
        expect(keys(report(300_000 + 9_000), content(300_000))).toContain('HybridSyncPlayDurationMatches');
    });

    it('detects PAL speed-up style frame rate differences', () => {
        const run = 6_000_000;
        expect(keys(report(run * 23.976 / 25), content(run))).toContain('HybridSyncPlayDurationScaled');
    });

    it('warns on unrelated durations', () => {
        const msgs = describeCompatibility(report(1_000_000), content(6_000_000));
        expect(msgs[1]).toMatchObject({ severity: 'warning', key: 'HybridSyncPlayDurationMismatch', args: [ '1:23:20' ] });
    });
});

describe('format', () => {
    it('formats times', () => {
        expect(formatTime(0)).toBe('0:00');
        expect(formatTime(65_999)).toBe('1:05');
        expect(formatTime(3_725_000)).toBe('1:02:05');
        expect(formatTime(null)).toBe('--:--');
        expect(formatTime(NaN)).toBe('--:--');
    });

    it('formats signed milliseconds', () => {
        expect(formatSignedMs(12.4)).toBe('+12');
        expect(formatSignedMs(-35)).toBe('-35');
        expect(formatSignedMs(0)).toBe('0');
    });
});

describe('identity helpers', () => {
    it('derives a separate device id for the hybrid player', () => {
        expect(hybridDeviceId('abc')).toBe('abc-hybrid');
    });

    it('keeps a guest device id per storage', () => {
        const map = new Map<string, string>();
        const storage = {
            getItem: (k: string) => map.get(k) ?? null,
            setItem: (k: string, v: string) => {
                map.set(k, v);
            }
        };
        const id = guestDeviceId(storage);
        expect(id).toMatch(/^guest-[0-9a-f]{32}$/);
        expect(guestDeviceId(storage)).toBe(id);
        expect(guestDeviceId(null)).not.toBe(id);
    });

    it('builds the MediaBrowser authorization header', () => {
        const device = { client: 'Jellyfin Web', deviceName: 'My "PC"', deviceId: 'd1', version: '10.11' };
        expect(authorizationHeader(device))
            .toBe('MediaBrowser Client="Jellyfin%20Web", Device="My%20PC", DeviceId="d1", Version="10.11"');
        expect(authorizationHeader(device, 'tok')).toMatch(/, Token="tok"$/);
    });

    it('encodes the client like the shared transport, so one device makes one server session', () => {
        // Regression: the app keeps "Jellyfin%20Web"; the token request sent it as is (server: "Jellyfin Web")
        // and the transport encoded it again (server: "Jellyfin%20Web"), giving two sessions.
        const device = appDeviceInfo({ deviceId: () => 'd1', deviceName: () => 'Chrome', appName: () => 'Jellyfin%20Web', appVersion: () => '13.0.0' });
        expect(device.client).toBe('Jellyfin Web');
        const clientOf = (header: string) => /Client="([^"]*)"/.exec(header)?.[1];
        expect(clientOf(authorizationHeader(device))).toBe(clientOf(buildAuthHeader(device)));
        expect(decodeURIComponent(clientOf(buildAuthHeader(device)) ?? '')).toBe('Jellyfin Web');
    });
});

describe('misc', () => {
    it('labels episodes like the server content descriptor', () => {
        expect(libraryItemLabel({ Id: '1', Name: 'Pilot', Type: 'Episode', SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 2 }))
            .toBe('Show – S01E02 – Pilot');
        expect(libraryItemLabel({ Id: '1', Name: 'Film', ProductionYear: 1999 })).toBe('Film (1999)');
    });

    it('builds the static stream URL', () => {
        expect(buildStreamUrl('https://h/base/', 'abc', 't k'))
            .toBe('https://h/base/Videos/abc/stream?static=true&ApiKey=t%20k');
    });
});
