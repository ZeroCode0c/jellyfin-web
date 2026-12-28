import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Transport } from '../shared/contracts';
import { HttpError } from '../shared/transport/http';
import { useGroupSnapshot } from './useGroupSnapshot';

function transportFailing(status: number): Transport {
    return {
        get: (path: string) => Promise.reject(new HttpError(status, 'Error', path, '')),
        post: () => Promise.resolve(undefined),
        onMessage: () => () => undefined
    } as unknown as Transport;
}

describe('useGroupSnapshot', () => {
    it('reports NotInGroup when the server says this session is in no group (404)', async () => {
        const { result } = renderHook(() => useGroupSnapshot(transportFailing(404)));
        await waitFor(() => expect(result.current.leftReason).toBe('NotInGroup'));
    });

    it('keeps the room as it is on other errors', async () => {
        const { result } = renderHook(() => useGroupSnapshot(transportFailing(500)));
        await new Promise(r => setTimeout(r, 20));
        expect(result.current.leftReason).toBeNull();
    });
});
