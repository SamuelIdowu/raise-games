import { apiFetch } from './fetch';
import type { Presence } from './presence';

export interface ChallengeCard {
  id: string;
  status: string;
  createdAt: string;
  game: { id: string; key: string; name: string };
  format: { id: string; key: string; name: string };
  timeWindow: { startsAt: string; endsAt: string };
  expiresAt: string;
  poster: {
    userId: string;
    username: string;
    rating: number;
    rankTier: string;
    rankLabel: string;
    provisional: boolean;
    wins: number;
    losses: number;
    draws: number;
    record: string;
    reputation: 'new';
    /** Online / last seen; null when hidden. */
    presence?: Presence | null;
  };
  stake: {
    amountMinor: number;
    currency: string;
    display: string;
    band: string | null;
  };
  /** Sprint 21: your rating gap to the poster (staked play warns at 200, blocks at 400). */
  ratingGap: number | null;
  isMine: boolean;
  /** Addressed to the viewer: a direct challenge, or a group they are in. */
  isForMe: boolean;
  /** Who can accept: anyone on the board, one player, or a group (first to accept plays). */
  audience: 'open' | 'direct' | 'group';
  /** Group challenges: the invited players (declined ones are marked). */
  group?: Array<{ userId: string; username: string; declined: boolean }>;
  /** Detail view only. */
  rules?: string;
  /** Detail view, direct challenges only. */
  target?: {
    userId: string;
    username: string;
    rating: number;
    wins: number;
    losses: number;
    draws: number;
    provisional: boolean;
  } | null;
}

export interface BoardQuery {
  game?: string;
  status?: 'open' | 'all';
  mine?: 'true' | 'false';
  forMe?: 'true' | 'false';
  campus?: string;
  city?: string;
  cursor?: string;
  limit?: number;
  /** Sprint 21: stake range in minor units (from a stake band). */
  minStake?: number;
  maxStake?: number;
  stakeBand?: string;
}

export interface BoardResponse {
  items: ChallengeCard[];
  nextCursor: string | null;
  needsActionCount: number;
}

export const ACCEPTANCE_WINDOWS = ['30m', '1h', '3h', '12h', '24h', 'until_start'] as const;
export type AcceptanceWindow = (typeof ACCEPTANCE_WINDOWS)[number];

export interface CreateChallengeRequest {
  gameKey: string;
  formatKey: string;
  rules?: string;
  startsAt: string;
  endsAt: string;
  /** How long it stays open for someone to accept; never past startsAt. Default until start (max 24h). */
  acceptanceWindow?: AcceptanceWindow;
  targetPlayerId?: string;
  /** Group challenge: 2-10 players; the first to accept plays. */
  targetPlayerIds?: string[];
  idempotencyKey?: string;
}

export const challengesApi = {
  list: (query: BoardQuery = {}) => {
    const params = new URLSearchParams();
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        params.set(key, String(value));
      }
    });
    return apiFetch<BoardResponse>(`/challenges?${params.toString()}`);
  },

  get: (id: string) => apiFetch<ChallengeCard>(`/challenges/${id}`),

  create: (data: CreateChallengeRequest) =>
    apiFetch<{ id: string }>('/challenges', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  /** Staked play across a 200+ rating gap needs `confirmRatingGap` (409 otherwise). */
  accept: (id: string, opts: { confirmRatingGap?: boolean } = {}) =>
    apiFetch<{ matchId: string }>(`/challenges/${id}/accept`, {
      method: 'PATCH',
      body: JSON.stringify(opts),
    }),

  decline: (id: string) =>
    apiFetch<{ success: boolean }>(`/challenges/${id}/decline`, {
      method: 'PATCH',
    }),

  cancel: (id: string) =>
    apiFetch<{ success: boolean }>(`/challenges/${id}/cancel`, {
      method: 'PATCH',
    }),
};
