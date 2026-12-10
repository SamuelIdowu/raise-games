'use client';

import { useEffect, useState } from 'react';
import { presenceApi, type Presence } from '@raise/api-client';

/** How often an open page re-reads a player's status (the server heartbeat is 60s). */
const REFRESH_MS = 60_000;

/**
 * One player's online status, kept fresh while the page is open. `null` while loading, when
 * hidden (privacy or a block), or on error; the badge then renders nothing.
 */
export function usePresence(userId: string | null | undefined): Presence | null {
  const [presence, setPresence] = useState<Presence | null>(null);

  useEffect(() => {
    if (!userId) return;
    let live = true;
    const load = () =>
      presenceApi
        .get([userId])
        .then((r) => live && setPresence(r.items[userId] ?? null))
        .catch(() => undefined);
    void load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [userId]);

  return userId ? presence : null;
}
