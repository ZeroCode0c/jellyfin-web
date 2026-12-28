import { describe, expect, it } from 'vitest';

import type { IdentifyCandidate } from '../shared/contracts';
import { candidateLabel, pickAutoCandidate } from './identify';

const c = (ItemId: string, Match: 'Hash' | 'Name', extra: Partial<IdentifyCandidate> = {}): IdentifyCandidate => ({ ItemId, Name: ItemId, Match, ...extra });

describe('pickAutoCandidate', () => {
    it('queues a hash match even when names also match', () => {
        expect(pickAutoCandidate([ c('a', 'Name'), c('b', 'Hash') ])?.ItemId).toBe('b');
    });
    it('queues the only name match', () => {
        expect(pickAutoCandidate([ c('a', 'Name') ])?.ItemId).toBe('a');
    });
    it('asks when several names match', () => {
        expect(pickAutoCandidate([ c('a', 'Name'), c('b', 'Name') ])).toBeNull();
    });
    it('has nothing to queue without candidates', () => {
        expect(pickAutoCandidate([])).toBeNull();
    });
});

describe('candidateLabel', () => {
    it('labels episodes with series, season and episode', () => {
        expect(candidateLabel(c('x', 'Name', { Name: 'The Day', SeriesName: 'Code Geass', ParentIndexNumber: 1, IndexNumber: 1 })))
            .toBe('Code Geass – S01E01 – The Day');
    });
    it('labels movies with their year', () => {
        expect(candidateLabel(c('x', 'Name', { Name: 'The Matrix', ProductionYear: 1999 }))).toBe('The Matrix (1999)');
    });
});
