/**
 * How long a challenge stays open for someone to accept (tester feedback 2026-12-07).
 *
 * The poster picks a window. The deadline is never later than the agreed start, so nobody
 * can accept a match whose time has already come. "until_start" is capped so a challenge
 * set for next week does not sit on the board all week.
 */
export const ACCEPTANCE_WINDOWS = ['30m', '1h', '3h', '12h', '24h', 'until_start'] as const;
export type AcceptanceWindow = (typeof ACCEPTANCE_WINDOWS)[number];

export const DEFAULT_ACCEPTANCE_WINDOW: AcceptanceWindow = 'until_start';

const HOUR = 60 * 60 * 1000;
/** Longest any challenge stays open, including "until start". */
export const MAX_ACCEPTANCE_MS = 24 * HOUR;

const WINDOW_MS: Record<Exclude<AcceptanceWindow, 'until_start'>, number> = {
  '30m': 30 * 60 * 1000,
  '1h': HOUR,
  '3h': 3 * HOUR,
  '12h': 12 * HOUR,
  '24h': 24 * HOUR,
};

/** Deadline for a challenge created at `now` that starts at `startsAt`. */
export function acceptanceDeadlineFor(
  now: Date,
  startsAt: Date,
  window: AcceptanceWindow = DEFAULT_ACCEPTANCE_WINDOW,
): Date {
  const span = window === 'until_start' ? MAX_ACCEPTANCE_MS : WINDOW_MS[window];
  return new Date(Math.min(now.getTime() + span, startsAt.getTime()));
}

/**
 * When to warn that a challenge is about to expire: an hour ahead for long windows, less
 * for short ones, so a 30-minute challenge is not "expiring" from the moment it is posted.
 */
export function expiringNoticeLeadMs(createdAt: Date, deadline: Date): number {
  const span = deadline.getTime() - createdAt.getTime();
  if (span >= 3 * HOUR) return HOUR;
  if (span >= HOUR) return 15 * 60 * 1000;
  return 10 * 60 * 1000;
}

/** Clock time in Lagos, e.g. "4:00 PM", for messages about time windows. */
export function lagosClock(d: Date): string {
  return d.toLocaleTimeString('en-NG', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Africa/Lagos',
  });
}
