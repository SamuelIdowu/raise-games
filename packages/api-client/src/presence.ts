import { apiFetch } from './fetch';

/** Online now / active in the last 15 minutes / last seen earlier. */
export type PresenceStatus = 'online' | 'recent' | 'away';

export interface Presence {
  status: PresenceStatus;
  /** Last connection; null while online, if never seen, or if over a week ago. */
  lastSeenAt: string | null;
}

export const presenceApi = {
  /** Up to 50 players. A null entry means hidden (privacy setting or a block). */
  get: (userIds: string[]) =>
    apiFetch<{ items: Record<string, Presence | null> }>(
      `/presence?ids=${encodeURIComponent(userIds.slice(0, 50).join(','))}`,
    ),
  settings: () => apiFetch<{ showActivity: boolean }>('/presence/settings'),
  updateSettings: (showActivity: boolean) =>
    apiFetch<{ showActivity: boolean }>('/presence/settings', {
      method: 'PUT',
      body: JSON.stringify({ showActivity }),
    }),
};
