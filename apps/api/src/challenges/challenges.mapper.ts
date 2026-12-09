import { rankTierForRating, rankTierLabel } from '../shared/ranks';
import type { Presence } from '../presence/presence';

export interface ChallengeCardRow {
  id: string;
  status: string;
  createdAt: Date;
  startsAt: Date;
  endsAt: Date;
  acceptanceDeadline: Date;
  stakeAmountMinor: number;
  currency: string;
  ratingGap: number | null;
  posterId: string;
  gameId: string;
  gameKey: string;
  gameName: string;
  formatId: string;
  formatKey: string;
  formatName: string;
  username: string | null;
  inGameId: string;
  rating: number;
  wins: number;
  losses: number;
  draws: number;
  provisional: boolean;
  targetPlayerId?: string | null;
}

/** A player a group challenge is offered to. */
export interface GroupMember {
  userId: string;
  username: string;
  /** They declined; the challenge stays open for the rest. */
  declined: boolean;
}

export interface ChallengeCardDto {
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
    /** Online / last seen, as the viewer may see it; null when hidden. Filled by the service. */
    presence?: Presence | null;
  };
  stake: {
    amountMinor: number;
    currency: string;
    display: string;
    band: string | null;
  };
  /**
   * Sprint 21: the viewer's rating gap to the poster for this game (null on your own
   * challenge or without a profile). Staked play warns from 200 and blocks from 400.
   */
  ratingGap: number | null;
  isMine: boolean;
  /** Addressed to the viewer (direct, or a group they are in): they can accept or decline. */
  isForMe: boolean;
  /** Who can accept: anyone on the board, one player, or a group (first to accept plays). */
  audience: 'open' | 'direct' | 'group';
  /** Group challenges only: the invited players. */
  group?: GroupMember[];
  /** Present in the detail view. */
  rules?: string;
  /** Present in detail view for direct challenges. */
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

function displayStatus(status: string, acceptanceDeadline: Date, now: Date): string {
  if (status === 'open' && acceptanceDeadline.getTime() <= now.getTime()) return 'expired';
  return status;
}

export function toChallengeCard(
  row: ChallengeCardRow,
  viewerId: string,
  now: Date = new Date(),
  group?: GroupMember[],
  viewerRating?: number,
): ChallengeCardDto {
  const inGroup = !!group?.some((m) => m.userId === viewerId && !m.declined);
  const rankTier = rankTierForRating(row.rating);

  return {
    id: row.id,
    status: displayStatus(row.status, row.acceptanceDeadline, now),
    createdAt: row.createdAt.toISOString(),
    game: { id: row.gameId, key: row.gameKey, name: row.gameName },
    format: { id: row.formatId, key: row.formatKey, name: row.formatName },
    timeWindow: {
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
    },
    expiresAt: row.acceptanceDeadline.toISOString(),
    poster: {
      userId: row.posterId,
      username: row.username ?? row.inGameId,
      rating: row.rating,
      rankTier,
      rankLabel: rankTierLabel(rankTier),
      provisional: row.provisional,
      wins: row.wins,
      losses: row.losses,
      draws: row.draws,
      record: `${row.wins}\u2013${row.losses}\u2013${row.draws}`,
      reputation: 'new',
    },
    stake: {
      amountMinor: row.stakeAmountMinor,
      currency: row.currency,
      display: stakeDisplay(row.stakeAmountMinor, row.currency),
      band: null,
    },
    ratingGap:
      row.posterId === viewerId || viewerRating === undefined
        ? null
        : Math.abs(row.rating - viewerRating),
    isMine: row.posterId === viewerId,
    isForMe: (Boolean(row.targetPlayerId) && row.targetPlayerId === viewerId) || inGroup,
    audience: group && group.length > 0 ? 'group' : row.targetPlayerId ? 'direct' : 'open',
    ...(group && group.length > 0 ? { group } : {}),
  };
}

/** "Free", "₦1,500" or "₦1,500.50" (other currencies: "1,500 XAB"). Minor units in. */
export function stakeDisplay(minor: number, currency: string): string {
  if (minor === 0) return 'Free';
  const major = (minor / 100).toLocaleString('en-NG', {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return currency === 'NGN' ? `₦${major}` : `${major} ${currency}`;
}
