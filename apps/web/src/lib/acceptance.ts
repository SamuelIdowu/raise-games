import type { AcceptanceWindow } from '@raise/api-client';

/**
 * Mirrors apps/api/src/challenges/acceptance.ts so the create sheet can say exactly when a
 * challenge will close. The server computes the real deadline.
 */
const HOUR = 3_600_000;
export const MAX_OPEN_MS = 24 * HOUR;

export const WINDOW_OPTIONS: Array<{ value: AcceptanceWindow; label: string; ms: number | null }> =
  [
    { value: 'until_start', label: 'Until it starts', ms: null },
    { value: '30m', label: '30 minutes', ms: HOUR / 2 },
    { value: '1h', label: '1 hour', ms: HOUR },
    { value: '3h', label: '3 hours', ms: 3 * HOUR },
    { value: '12h', label: '12 hours', ms: 12 * HOUR },
    { value: '24h', label: '24 hours', ms: 24 * HOUR },
  ];

/** When a challenge posted at `now` will stop taking accepts. */
export function closesAt(now: number, startsAt: number, window: AcceptanceWindow): number {
  const option = WINDOW_OPTIONS.find((o) => o.value === window);
  return Math.min(now + (option?.ms ?? MAX_OPEN_MS), startsAt);
}

/** Windows worth offering: shorter than the time left before the start (plus "until start"). */
export function windowsFor(now: number, startsAt: number | null) {
  if (startsAt === null) return WINDOW_OPTIONS;
  const left = startsAt - now;
  return WINDOW_OPTIONS.filter((o) => o.ms === null || o.ms < left);
}

/** Below this, the countdown turns urgent. */
export const URGENT_MS = 10 * 60_000;
