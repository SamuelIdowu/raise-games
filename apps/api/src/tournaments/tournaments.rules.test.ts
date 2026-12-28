import { describe, expect, it } from 'vitest';
import type { Standing } from './engines';
import {
  canCheckIn,
  canRegister,
  draftProblems,
  matchTiming,
  winsNeeded,
  needsReview,
  nextStatus,
  potAndFee,
  splitPrizes,
  type TournamentDraft,
} from './tournaments.rules';

const at = (iso: string): Date => new Date(iso);

const draft = (over: Partial<TournamentDraft> = {}): TournamentDraft => ({
  format: 'single_elim',
  scheduleMode: 'round_deadline',
  minPlayers: 4,
  maxPlayers: 16,
  entryFeeMinor: 100_000,
  prizeTable: [
    { place: 1, bps: 6000 },
    { place: 2, bps: 3000 },
    { place: 3, bps: 1000 },
  ],
  registrationOpensAt: at('2026-12-01T10:00:00Z'),
  registrationClosesAt: at('2026-12-05T10:00:00Z'),
  startsAt: at('2026-12-05T12:00:00Z'),
  roundHours: 24,
  ...over,
});

const row = (entryId: string, place: number): Standing => ({
  entryId,
  place,
  wins: 0,
  losses: 0,
  draws: 0,
  scoreDiff: 0,
});

describe('draftProblems', () => {
  it('accepts a valid draft', () => {
    expect(draftProblems(draft())).toEqual([]);
  });

  it.each<[Partial<TournamentDraft>, string]>([
    [{ minPlayers: 1 }, 'players_range'],
    [{ minPlayers: 20, maxPlayers: 16 }, 'players_range'],
    [{ maxPlayers: 257 }, 'players_range'],
    [{ format: 'round_robin', maxPlayers: 40 }, 'too_many_for_round_robin'],
    [{ entryFeeMinor: -1 }, 'entry_fee_negative'],
    [{ prizeTable: [] }, 'prize_table_empty'],
    [{ prizeTable: [{ place: 1, bps: 9000 }] }, 'prize_table_sum'],
    [
      {
        prizeTable: [
          { place: 1, bps: 5000 },
          { place: 3, bps: 5000 },
        ],
      },
      'prize_places',
    ],
    [
      {
        prizeTable: [
          { place: 1, bps: 3000 },
          { place: 2, bps: 7000 },
        ],
      },
      'prize_places',
    ],
    [{ minPlayers: 2 }, 'prize_places_exceed_min_players'],
    [{ registrationClosesAt: at('2026-12-01T09:00:00Z') }, 'registration_window'],
    [{ startsAt: at('2026-12-04T10:00:00Z') }, 'start_before_registration_closes'],
    [{ roundHours: 0 }, 'round_hours'],
    [{ scheduleMode: 'fixed_start', checkInMinutes: undefined }, 'check_in_minutes'],
    [{ format: 'swiss', swissRounds: 16 }, 'swiss_rounds'],
  ])('flags %o as %s', (over, problem) => {
    expect(draftProblems(draft(over))).toContain(problem);
  });

  it('allows a free event', () => {
    expect(draftProblems(draft({ entryFeeMinor: 0 }))).toEqual([]);
  });
});

describe('draftProblems with a clock', () => {
  it('rejects a draft whose registration has already closed', () => {
    const d = draft();
    const closes = d.registrationClosesAt.getTime();
    expect(draftProblems(d, new Date(closes))).toEqual(['registration_already_closed']);
    expect(draftProblems(d, new Date(closes - 1))).toEqual([]);
  });
});

describe('needsReview', () => {
  it('reviews only paid events hosted by players', () => {
    expect(needsReview({ entryFeeMinor: 100 }, false)).toBe(true);
    expect(needsReview({ entryFeeMinor: 0 }, false)).toBe(false);
    expect(needsReview({ entryFeeMinor: 100 }, true)).toBe(false);
  });
});

describe('nextStatus', () => {
  it('sends a player-hosted event to review and a staff event straight to registration', () => {
    expect(nextStatus('draft', 'submit')).toBe('pending_review');
    expect(nextStatus('draft', 'submit', { skipReview: true })).toBe('registration_open');
  });

  it('walks the happy path', () => {
    expect(nextStatus('pending_review', 'approve')).toBe('registration_open');
    expect(nextStatus('registration_open', 'open_check_in')).toBe('check_in');
    expect(nextStatus('check_in', 'start')).toBe('in_progress');
    expect(nextStatus('in_progress', 'complete')).toBe('completed');
  });

  it('refuses moves out of finished states', () => {
    expect(nextStatus('completed', 'cancel')).toBeNull();
    expect(nextStatus('cancelled', 'start')).toBeNull();
    expect(nextStatus('draft', 'start')).toBeNull();
  });
});

describe('registration and check-in windows', () => {
  const t = {
    registrationOpensAt: at('2026-12-01T10:00:00Z'),
    registrationClosesAt: at('2026-12-05T10:00:00Z'),
  };
  it('only while open and inside the window', () => {
    expect(canRegister('registration_open', at('2026-12-02T00:00:00Z'), t)).toBe(true);
    expect(canRegister('registration_open', at('2026-12-05T10:00:00Z'), t)).toBe(false);
    expect(canRegister('pending_review', at('2026-12-02T00:00:00Z'), t)).toBe(false);
  });

  it('check-in opens N minutes before the start', () => {
    const c = { startsAt: at('2026-12-05T12:00:00Z'), checkInMinutes: 30 };
    expect(canCheckIn('check_in', at('2026-12-05T11:29:00Z'), c)).toBe(false);
    expect(canCheckIn('check_in', at('2026-12-05T11:45:00Z'), c)).toBe(true);
    expect(canCheckIn('check_in', at('2026-12-05T12:00:00Z'), c)).toBe(false);
  });
});

describe('potAndFee', () => {
  it('rounds the fee down', () => {
    expect(potAndFee(1_000, 7, 1_000)).toEqual({ pot: 7_000, fee: 700, pool: 6_300 });
    expect(potAndFee(333, 3, 1_000)).toEqual({ pot: 999, fee: 99, pool: 900 });
  });
});

describe('splitPrizes', () => {
  const table = [
    { place: 1, bps: 6000 },
    { place: 2, bps: 3000 },
    { place: 3, bps: 1000 },
  ];
  const sum = (a: { amountMinor: number }[]): number => a.reduce((s, x) => s + x.amountMinor, 0);

  it('pays each place its share', () => {
    const awards = splitPrizes(10_000, table, [row('a', 1), row('b', 2), row('c', 3), row('d', 4)]);
    expect(awards).toEqual([
      { entryId: 'a', amountMinor: 6000 },
      { entryId: 'b', amountMinor: 3000 },
      { entryId: 'c', amountMinor: 1000 },
    ]);
  });

  it('splits tied places over the shares they cover', () => {
    const awards = splitPrizes(10_000, [...table, { place: 4, bps: 0 }].slice(0, 3), [
      row('a', 1),
      row('b', 2),
      row('c', 3),
      row('d', 3),
    ]);
    // c and d share 3rd (10%) and 4th (unpaid): 500 each.
    expect(awards.find((x) => x.entryId === 'c')!.amountMinor).toBe(500);
    expect(awards.find((x) => x.entryId === 'd')!.amountMinor).toBe(500);
    expect(sum(awards)).toBe(10_000);
  });

  it('rolls unreached places into the paid ones so the whole pool is paid', () => {
    const awards = splitPrizes(9_000, table, [row('a', 1), row('b', 2)]);
    expect(sum(awards)).toBe(9_000);
    expect(awards[0]).toEqual({ entryId: 'a', amountMinor: 6000 });
    expect(awards[1]).toEqual({ entryId: 'b', amountMinor: 3000 });
  });

  it('gives rounding leftovers to the best places, never losing a unit', () => {
    const awards = splitPrizes(1_001, table, [row('a', 1), row('b', 1), row('c', 3)]);
    expect(sum(awards)).toBe(1_001);
  });

  it.each([1, 7, 99, 12_345, 1_000_003])('always pays exactly the pool (%i)', (pool) => {
    const standings = ['a', 'b', 'c', 'd', 'e'].map((e, i) => row(e, i < 2 ? 1 : i + 1));
    expect(sum(splitPrizes(pool, table, standings))).toBe(pool);
  });

  it('pays nothing from an empty pool', () => {
    expect(splitPrizes(0, table, [row('a', 1)])).toEqual([]);
  });
});

describe('best-of and match timing', () => {
  it('allows best-of 3 and 5 in elimination formats only', () => {
    expect(draftProblems(draft({ bestOf: 3 }))).toEqual([]);
    expect(draftProblems(draft({ bestOf: 4 }))).toContain('best_of');
    expect(draftProblems(draft({ format: 'swiss', bestOf: 3 }))).toContain('best_of');
  });

  it('needs a majority of games', () => {
    expect([1, 3, 5].map(winsNeeded)).toEqual([1, 2, 3]);
  });

  it('gives deadline-mode matches the round length from creation', () => {
    const now = at('2026-12-05T13:00:00Z');
    const t = matchTiming(
      { scheduleMode: 'round_deadline', startsAt: at('2026-12-05T12:00:00Z'), roundHours: 24 },
      now,
    );
    expect(t.startsAt).toEqual(now);
    expect(t.resultDeadline).toEqual(at('2026-12-06T13:00:00Z'));
  });

  it('puts fixed-start matches on the next slot at least 10 minutes away', () => {
    const base = {
      scheduleMode: 'fixed_start' as const,
      startsAt: at('2026-12-05T12:00:00Z'),
      roundHours: 2,
    };
    expect(matchTiming(base, at('2026-12-05T11:00:00Z')).startsAt).toEqual(
      at('2026-12-05T12:00:00Z'),
    );
    expect(matchTiming(base, at('2026-12-05T11:55:00Z')).startsAt).toEqual(
      at('2026-12-05T14:00:00Z'),
    );
    const late = matchTiming(base, at('2026-12-05T13:10:00Z'));
    expect(late.startsAt).toEqual(at('2026-12-05T14:00:00Z'));
    expect(late.resultDeadline).toEqual(at('2026-12-05T16:00:00Z'));
  });
});
