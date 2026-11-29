export function canonicalPair(userX: string, userY: string): { userAId: string; userBId: string } {
  return userX < userY ? { userAId: userX, userBId: userY } : { userAId: userY, userBId: userX };
}

export function ratingGapBetween(ratingA: number, ratingB: number): number {
  return Math.abs(ratingA - ratingB);
}

/**
 * ADR 0003 §4: staked play and the rating gap. At 200 the stronger player expects ~0.76
 * (3:1), so the board warns and accepting needs a confirmation; at 400 (~0.91) staked play
 * is blocked. Free play is never blocked.
 */
export const RATING_GAP_WARN = 200;
export const RATING_GAP_BLOCK = 400;

export type GapDecision = 'ok' | 'confirm' | 'blocked';

export function stakedGapDecision(gap: number, stakeMinor: number): GapDecision {
  if (stakeMinor <= 0) return 'ok';
  if (gap >= RATING_GAP_BLOCK) return 'blocked';
  if (gap >= RATING_GAP_WARN) return 'confirm';
  return 'ok';
}
