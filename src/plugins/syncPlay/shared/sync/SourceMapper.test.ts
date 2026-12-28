// @vitest-environment node
import { describe, expect, it } from 'vitest';

import type { MemberSourceStatus } from '../contracts';
import { SourceMapper } from './SourceMapper';

const status = (offsetMs: number, scale: number): MemberSourceStatus => ({
    SessionId: 's', PlaylistItemId: 'p', Kind: 'Local', Status: 'Aligned', OffsetTicks: offsetMs * 10000, Scale: scale
});

describe('SourceMapper', () => {
    it('is the identity by default', () => {
        const m = new SourceMapper();
        expect(m.toContent(1234)).toBe(1234);
        expect(m.toLocal(1234)).toBe(1234);
        expect(m.baseRate).toBe(1);
        expect(m.status).toBeNull();
    });

    it('maps content = local * scale + offset and back', () => {
        const m = new SourceMapper();
        expect(m.update(status(-2500, 25 / 23.976))).toBe(true);
        const local = 600000;
        const content = m.toContent(local);
        expect(content).toBeCloseTo(local * 25 / 23.976 - 2500, 6);
        expect(m.toLocal(content)).toBeCloseTo(local, 6);
        expect(m.baseRate).toBeCloseTo(23.976 / 25, 9);
        expect(m.update(status(-2500, 25 / 23.976))).toBe(false);
        expect(m.matchStatus).toBe('Aligned');
    });

    it('ignores invalid scales and resets', () => {
        const m = new SourceMapper();
        m.update(status(1000, 0));
        expect(m.scale).toBe(1);
        expect(m.toContent(0)).toBe(1000);
        m.reset();
        expect(m.toContent(0)).toBe(0);
    });
});
