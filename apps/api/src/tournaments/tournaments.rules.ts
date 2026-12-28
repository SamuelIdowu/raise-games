/**
 * Stage 3 tournament rules: pure validation, status changes and prize maths. No I/O, so
 * every rule is unit-tested (tournaments.rules.test.ts).
 */
import type { Standing, TournamentFormat } from './engines';

export type TournamentStatus =
  | 'draft'
  | 'pending_review'
  | 'registration_open'
  | 'check_in'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

export type ScheduleMode = 'round_deadline' | 'fixed_start';

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 256;
/** Round robin grows as n²; keep a single group playable. */
export const MAX_ROUND_ROBIN_PLAYERS = 32;
export const BPS_TOTAL = 10_000;
export const MIN_ROUND_HOURS = 1;
export const MAX_ROUND_HOURS = 14 * 24;

export interface PrizeShare {
  place: number;
  bps: number;
}

export interface TournamentDraft {
  format: TournamentFormat;
  scheduleMode: ScheduleMode;
  minPlayers: number;
  maxPlayers: number;
  entryFeeMinor: number;
  prizeTable: PrizeShare[];
  registrationOpensAt: Date;
  registrationClosesAt: Date;
  startsAt: Date;
  /** Hours per round: how long a match stays open, or the gap between fixed start slots. */
  roundHours?: number;
  /** fixed_start: check-in opens this many minutes before the start. */
  checkInMinutes?: number;
  swissRounds?: number;
  /** Elimination formats only: games per series (1, 3 or 5). */
  bestOf?: number;
}

export type DraftProblem =
  | 'players_range'
  | 'too_many_for_round_robin'
  | 'entry_fee_negative'
  | 'prize_table_empty'
  | 'prize_table_sum'
  | 'prize_places'
  | 'prize_places_exceed_min_players'
  | 'registration_window'
  | 'start_before_registration_closes'
  | 'registration_already_closed'
  | 'round_hours'
  | 'check_in_minutes'
  | 'swiss_rounds'
  | 'best_of';

/** What each problem means for the organizer (sent as the error message). */
export const DRAFT_PROBLEM_TEXT: Record<DraftProblem, string> = {
  players_range:
    'The minimum number of players must be at least 2 and not above the maximum (256 at most).',
  too_many_for_round_robin: 'Round robin allows up to 32 players.',
  entry_fee_negative: 'The entry fee cannot be negative.',
  prize_table_empty: 'Choose how the prize pool is split.',
  prize_table_sum: 'Prize shares must add up to 100%.',
  prize_places: 'Prize places must run 1, 2, 3… and never pay a lower place more.',
  prize_places_exceed_min_players:
    'The prize table pays more places than the minimum number of players.',
  registration_window: 'Registration must close after it opens.',
  start_before_registration_closes: 'The start must be after registration closes.',
  registration_already_closed:
    'Registration would already be closed. Move the registration and start dates later.',
  round_hours: 'The round length must be between 1 hour and 14 days.',
  check_in_minutes: 'Check-in must open 5 to 1440 minutes before the start.',
  swiss_rounds: 'Swiss rounds must be fewer than the maximum number of players.',
  best_of: 'Best of 3 or 5 is only for elimination formats.',
};

/**
 * Every problem with a draft; an empty list means it can be submitted. With `now`, dates that
 * have already passed count too: an event can wait in review past its own registration.
 */
export function draftProblems(d: TournamentDraft, now?: Date): DraftProblem[] {
  const p: DraftProblem[] = [];
  if (
    !Number.isInteger(d.minPlayers) ||
    !Number.isInteger(d.maxPlayers) ||
    d.minPlayers < MIN_PLAYERS ||
    d.maxPlayers > MAX_PLAYERS ||
    d.minPlayers > d.maxPlayers
  ) {
    p.push('players_range');
  }
  if (d.format === 'round_robin' && d.maxPlayers > MAX_ROUND_ROBIN_PLAYERS) {
    p.push('too_many_for_round_robin');
  }
  if (!Number.isInteger(d.entryFeeMinor) || d.entryFeeMinor < 0) p.push('entry_fee_negative');

  if (d.prizeTable.length === 0) {
    p.push('prize_table_empty');
  } else {
    const sum = d.prizeTable.reduce((s, x) => s + x.bps, 0);
    if (sum !== BPS_TOTAL || d.prizeTable.some((x) => !Number.isInteger(x.bps) || x.bps <= 0)) {
      p.push('prize_table_sum');
    }
    const places = d.prizeTable.map((x) => x.place).sort((a, b) => a - b);
    // Places must be 1..k with no gaps or repeats, and shares must not grow down the table.
    const contiguous = places.every((pl, i) => pl === i + 1);
    const sorted = [...d.prizeTable].sort((a, b) => a.place - b.place);
    const nonIncreasing = sorted.every((x, i) => i === 0 || x.bps <= sorted[i - 1]!.bps);
    if (!contiguous || !nonIncreasing) p.push('prize_places');
    // Every paid place must be reachable even at the smallest field.
    if (places.length > d.minPlayers) p.push('prize_places_exceed_min_players');
  }

  const { registrationOpensAt: opens, registrationClosesAt: closes, startsAt } = d;
  if (!(opens < closes)) p.push('registration_window');
  if (startsAt < closes) p.push('start_before_registration_closes');
  if (now && closes <= now) p.push('registration_already_closed');

  // Both modes need a round length: in round_deadline it is how long each match stays
  // open; in fixed_start it is the gap between match start slots.
  const h = d.roundHours;
  if (h === undefined || !Number.isInteger(h) || h < MIN_ROUND_HOURS || h > MAX_ROUND_HOURS) {
    p.push('round_hours');
  }
  if (d.scheduleMode === 'fixed_start') {
    const m = d.checkInMinutes;
    if (m === undefined || !Number.isInteger(m) || m < 5 || m > 24 * 60) p.push('check_in_minutes');
  }
  if (d.format === 'swiss' && d.swissRounds !== undefined) {
    if (!Number.isInteger(d.swissRounds) || d.swissRounds < 1 || d.swissRounds >= d.maxPlayers) {
      p.push('swiss_rounds');
    }
  }
  const bestOf = d.bestOf ?? 1;
  const elimination = d.format === 'single_elim' || d.format === 'double_elim';
  if (![1, 3, 5].includes(bestOf) || (!elimination && bestOf !== 1)) p.push('best_of');
  return p;
}

/** Games a player must win to take a best-of series (1 → 1, 3 → 2, 5 → 3). */
export const winsNeeded = (bestOf: number): number => Math.floor(bestOf / 2) + 1;

/**
 * When a newly created match is due.
 * - round_deadline: the match must have a result `roundHours` after it is created.
 * - fixed_start: matches start on fixed slots (startsAt + k × roundHours); a match takes the
 *   first slot at least `leadMinutes` away, so players get notice. Results are due by the
 *   next slot.
 */
export function matchTiming(
  t: { scheduleMode: ScheduleMode; startsAt: Date; roundHours: number },
  now: Date,
  leadMinutes = 10,
): { startsAt: Date; resultDeadline: Date } {
  const slotMs = t.roundHours * 3_600_000;
  if (t.scheduleMode === 'round_deadline') {
    return { startsAt: now, resultDeadline: new Date(now.getTime() + slotMs) };
  }
  const earliest = now.getTime() + leadMinutes * 60_000;
  const k = Math.max(0, Math.ceil((earliest - t.startsAt.getTime()) / slotMs));
  const start = t.startsAt.getTime() + k * slotMs;
  return { startsAt: new Date(start), resultDeadline: new Date(start + slotMs) };
}

// ---------------------------------------------------------------------------------------
// Status machine
// ---------------------------------------------------------------------------------------

export type TournamentAction =
  | 'submit' // organizer: draft → pending_review, or registration_open when no review is needed
  | 'approve' // staff: pending_review → registration_open
  | 'reject' // staff: pending_review → draft
  | 'open_check_in' // job/organizer: registration_open → check_in (fixed_start)
  | 'start' // job/organizer: registration_open | check_in → in_progress
  | 'complete' // engine: in_progress → completed
  | 'cancel'; // organizer/staff: anything not finished → cancelled

const TRANSITIONS: Record<TournamentAction, { from: TournamentStatus[]; to: TournamentStatus }> = {
  submit: { from: ['draft'], to: 'pending_review' },
  approve: { from: ['pending_review'], to: 'registration_open' },
  reject: { from: ['pending_review'], to: 'draft' },
  open_check_in: { from: ['registration_open'], to: 'check_in' },
  start: { from: ['registration_open', 'check_in'], to: 'in_progress' },
  complete: { from: ['in_progress'], to: 'completed' },
  cancel: {
    from: ['draft', 'pending_review', 'registration_open', 'check_in', 'in_progress'],
    to: 'cancelled',
  },
};

/**
 * Owner decision 2026-12-26: only player-hosted events that charge an entry fee wait for
 * staff. Free events and staff-hosted ones open as soon as they are submitted.
 */
export function needsReview(t: { entryFeeMinor: number }, hostIsStaff: boolean): boolean {
  return !hostIsStaff && t.entryFeeMinor > 0;
}

/**
 * The status an action leads to, or null when it is not allowed from `from`.
 * Events that need no review (`needsReview`) go straight to registration_open on submit.
 */
export function nextStatus(
  from: TournamentStatus,
  action: TournamentAction,
  opts: { skipReview?: boolean } = {},
): TournamentStatus | null {
  const t = TRANSITIONS[action];
  if (!t.from.includes(from)) return null;
  if (action === 'submit' && opts.skipReview) return 'registration_open';
  return t.to;
}

export const isFinished = (s: TournamentStatus): boolean => s === 'completed' || s === 'cancelled';

/** Players can join or leave only while registration is open and before it closes. */
export function canRegister(
  status: TournamentStatus,
  now: Date,
  t: { registrationOpensAt: Date; registrationClosesAt: Date },
): boolean {
  return (
    status === 'registration_open' && now >= t.registrationOpensAt && now < t.registrationClosesAt
  );
}

/** Fixed-start events check in during the window before the start; deadline events skip it. */
export function canCheckIn(
  status: TournamentStatus,
  now: Date,
  t: { startsAt: Date; checkInMinutes: number },
): boolean {
  const opens = new Date(t.startsAt.getTime() - t.checkInMinutes * 60_000);
  return (
    (status === 'check_in' || status === 'registration_open') && now >= opens && now < t.startsAt
  );
}

// ---------------------------------------------------------------------------------------
// Prize maths
// ---------------------------------------------------------------------------------------

export interface PrizeAward {
  entryId: string;
  amountMinor: number;
}

/**
 * Split the prize pool (pot after the platform fee) over final standings.
 *
 * - A place's share is pot × bps / 10000, rounded down.
 * - Players tied for a place pool the shares of every place they cover and split them
 *   equally (two players tied for 3rd with a 3rd/4th table split both shares).
 * - Places nobody reached (a smaller field than the table) roll their share into the
 *   paid places, in proportion to the table, so the whole pot is always paid out.
 * - Rounding leftovers go to the best-placed winners, one minor unit each, in order.
 */
export function splitPrizes(
  pool: number,
  table: PrizeShare[],
  standings: Standing[],
): PrizeAward[] {
  if (pool <= 0 || standings.length === 0) return [];
  const byPlace = new Map(table.map((s) => [s.place, s.bps]));
  const ordered = [...standings].sort((a, b) => a.place - b.place);

  // Group tied players and work out which table places each group covers.
  const groups: { place: number; entries: string[] }[] = [];
  for (const s of ordered) {
    const g = groups[groups.length - 1];
    if (g && g.place === s.place) g.entries.push(s.entryId);
    else groups.push({ place: s.place, entries: [s.entryId] });
  }
  const groupBps = groups.map((g) => {
    let bps = 0;
    for (let pl = g.place; pl < g.place + g.entries.length; pl++) bps += byPlace.get(pl) ?? 0;
    return bps;
  });
  const paidBps = groupBps.reduce((a, b) => a + b, 0);
  if (paidBps === 0) return [];

  const awards: PrizeAward[] = [];
  groups.forEach((g, i) => {
    const share = Math.floor((pool * groupBps[i]!) / paidBps);
    const each = Math.floor(share / g.entries.length);
    for (const e of g.entries)
      if (each > 0 || groupBps[i]! > 0) awards.push({ entryId: e, amountMinor: each });
  });
  let leftover = pool - awards.reduce((s, a) => s + a.amountMinor, 0);
  for (let i = 0; leftover > 0 && awards.length > 0; i = (i + 1) % awards.length) {
    awards[i]!.amountMinor += 1;
    leftover -= 1;
  }
  return awards.filter((a) => a.amountMinor > 0);
}

/** Pot and fee for a tournament: fee rounds down, like challenge pots (ledger feeFor). */
export function potAndFee(
  entryFeeMinor: number,
  entrants: number,
  feeBps: number,
): { pot: number; fee: number; pool: number } {
  const pot = entryFeeMinor * entrants;
  const fee = Math.floor((pot * feeBps) / BPS_TOTAL);
  return { pot, fee, pool: pot - fee };
}
