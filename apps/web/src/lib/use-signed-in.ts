'use client';

import { useSyncExternalStore } from 'react';
import { isAuthenticated } from '@raise/api-client';

const subscribe = () => () => {};

/**
 * Whether this browser holds a session. Tokens live in localStorage, so the server and the
 * first render get null (not known yet).
 */
export function useSignedIn(): boolean | null {
  return useSyncExternalStore<boolean | null>(subscribe, isAuthenticated, () => null);
}
