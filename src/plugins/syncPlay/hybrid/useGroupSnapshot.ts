import { useCallback, useEffect, useState } from 'react';

import type { ContentDescriptor, GroupUpdateType, HybridGroupState, Transport } from '../shared/contracts';
import { hybridApi } from './api';

const REFRESH_TYPES: GroupUpdateType[] = [ 'GroupJoined', 'UserJoined', 'UserLeft', 'PlayQueue', 'LeaderChanged' ];
const LEFT_TYPES: GroupUpdateType[] = [ 'GroupLeft', 'NotInGroup', 'GroupDoesNotExist', 'LibraryAccessDenied' ];

/**
 * Group state and content list straight from the transport, independent of the sync session
 * (so the page can show members and the playing item before a source is chosen).
 */
export function useGroupSnapshot(transport: Transport | null) {
    const [ state, setState ] = useState<HybridGroupState | null>(null);
    const [ content, setContent ] = useState<ContentDescriptor[]>([]);
    const [ leftReason, setLeftReason ] = useState<GroupUpdateType | null>(null);
    const [ tick, setTick ] = useState(0);

    const refresh = useCallback(() => setTick(n => n + 1), []);

    useEffect(() => {
        if (!transport) return;
        let alive = true;
        hybridApi.getState(transport)
            .then(s => {
                if (alive && s) setState(s);
            })
            .catch(() => undefined);
        hybridApi.getContent(transport)
            .then(c => {
                if (alive) setContent(c ?? []);
            })
            .catch(() => undefined);
        return () => {
            alive = false;
        };
    }, [ transport, tick ]);

    useEffect(() => {
        if (!transport) return;
        return transport.onMessage(msg => {
            if (msg.MessageType !== 'SyncPlayGroupUpdate') return;
            const update = msg.Data;
            if (update.Type === 'HybridState') {
                setState(update.Data as HybridGroupState);
            } else if (REFRESH_TYPES.indexOf(update.Type) >= 0) {
                if (update.Type === 'GroupJoined') setLeftReason(null);
                refresh();
            } else if (LEFT_TYPES.indexOf(update.Type) >= 0) {
                setLeftReason(update.Type);
            }
        });
    }, [ transport, refresh ]);

    return { state, content, leftReason, refresh };
}
