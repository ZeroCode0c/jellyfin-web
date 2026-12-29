import React from 'react';
import type { RouteObject } from 'react-router-dom';

import ConnectionRequired from 'components/ConnectionRequired';
import ErrorBoundary from 'components/router/ErrorBoundary';

import { HYBRID_JOIN_ROUTE, HYBRID_MPV_ROUTE, HYBRID_PLAYER_ROUTE } from './links';

/**
 * Hybrid SyncPlay pages. Registered at the top level of the router (outside the app layouts):
 * both are standalone full-screen pages.
 *  - `syncplay/hybrid` requires a signed-in user;
 *  - `syncplay/join` and `syncplay/mpv` are public and must work without any stored server or
 *    login, so they are not wrapped in ConnectionRequired (which bounces anonymous visitors to
 *    the login page).
 */
export const HYBRID_SYNCPLAY_ROUTES: RouteObject[] = [
    {
        path: HYBRID_PLAYER_ROUTE,
        element: <ConnectionRequired level='user' />,
        ErrorBoundary,
        children: [
            {
                index: true,
                lazy: async () => ({ Component: (await import('./pages/HybridPage')).default })
            }
        ]
    },
    {
        path: HYBRID_JOIN_ROUTE,
        ErrorBoundary,
        lazy: async () => ({ Component: (await import('./pages/JoinPage')).default })
    },
    {
        path: HYBRID_MPV_ROUTE,
        ErrorBoundary,
        lazy: async () => ({ Component: (await import('./pages/MpvPage')).default })
    }
];

/** True for router paths of the hybrid pages (used to hide the legacy app header). */
export const isHybridSyncPlayPath = (pathname: string) => pathname.startsWith('/syncplay/');
