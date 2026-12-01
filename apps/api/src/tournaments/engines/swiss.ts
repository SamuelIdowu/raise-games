import { assertEntries, feed, isSettled, makeNode, placesFromGroups, tally } from './core';
import type { Engine } from './engine';
import { POINTS_DRAW, POINTS_WIN } from './round-robin';
import type { BracketState, FormatConfig, Standing } from './types';

const key = (round: number, pos: number): string => `S${round}-${pos}`;
const MAX_PAIRING_STEPS = 200_000;

export function defaultSwissRounds(players: number): number {
  return Math.max(1, Math.ceil(Math.log2(players)));
}

/**
 * Swiss: a fixed number of rounds; each round pairs players on similar points who have
 * not met yet. With an odd field the lowest-ranked player without a bye sits out and
 * scores a win. Only the current round's nodes exist; the next round is paired once
 * every node of the current one has settled.
 */
export const swiss: Engine = {
  allowsDraw: true,

  create(entries: string[], config: FormatConfig): BracketState {
    assertEntries(entries);
    const maxRounds = entries.length % 2 === 0 ? entries.length - 1 : entries.length;
    const rounds = Math.min(config.swissRounds ?? defaultSwissRounds(entries.length), maxRounds);
    const state: BracketState = {
      format: 'swiss',
      config: { ...config, swissRounds: rounds },
      entries: [...entries],
      nodes: [],
      totalRounds: rounds,
    };
    // Round 1: top half of the seeds against the bottom half (1 v n/2+1, ...).
    const field = [...entries];
    const bye = field.length % 2 === 1 ? field.pop()! : null;
    const half = field.length / 2;
    const pairs: [string, string][] = [];
    for (let i = 0; i < half; i++) pairs.push([field[i]!, field[i + half]!]);
    addRound(state, 1, pairs, bye);
    return state;
  },

  advance(state: BracketState): void {
    const current = currentRound(state);
    if (current >= state.totalRounds) return;
    if (!state.nodes.filter((n) => n.round === current).every(isSettled)) return;

    const ranked = rankOrder(state);
    const hadBye = new Set(state.nodes.filter((n) => n.status === 'bye').map((n) => n.winner!));
    let bye: string | null = null;
    let field = ranked;
    if (ranked.length % 2 === 1) {
      bye = [...ranked].reverse().find((e) => !hadBye.has(e)) ?? ranked[ranked.length - 1]!;
      field = ranked.filter((e) => e !== bye);
    }
    const met = metPairs(state);
    const pairs = pairAvoidingRematches(field, met) ?? adjacentPairs(field);
    addRound(state, current + 1, pairs, bye);
  },

  isComplete(state: BracketState): boolean {
    return currentRound(state) === state.totalRounds && state.nodes.every(isSettled);
  },

  standings(state: BracketState): Standing[] {
    const pointsWin = state.config.pointsWin ?? POINTS_WIN;
    const pointsDraw = state.config.pointsDraw ?? POINTS_DRAW;
    const t = tally(state, { pointsWin, pointsDraw, byeIsWin: true });
    const buchholz = buchholzOf(state, t);
    const sig = (e: string): number[] => [
      t.get(e)!.points,
      buchholz.get(e)!,
      t.get(e)!.scoreDiff,
      t.get(e)!.wins,
    ];
    const cmp = (x: string, y: string): number => {
      const a = sig(x);
      const b = sig(y);
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return b[i]! - a[i]!;
      return 0;
    };
    const sorted = [...state.entries].sort(cmp);
    const groups: string[][] = [];
    for (const e of sorted) {
      const last = groups[groups.length - 1];
      if (last && cmp(last[0]!, e) === 0) last.push(e);
      else groups.push([e]);
    }
    const places = placesFromGroups(groups);
    return sorted.map((e) => ({
      entryId: e,
      place: places.get(e)!,
      wins: t.get(e)!.wins,
      losses: t.get(e)!.losses,
      draws: t.get(e)!.draws,
      points: t.get(e)!.points,
      buchholz: buchholz.get(e)!,
      scoreDiff: t.get(e)!.scoreDiff,
    }));
  },
};

function currentRound(state: BracketState): number {
  return state.nodes.reduce((m, n) => Math.max(m, n.round), 0);
}

function addRound(
  state: BracketState,
  round: number,
  pairs: [string, string][],
  bye: string | null,
): void {
  const fed: [string, string | null, string | null][] = [];
  pairs.forEach(([x, y], i) => {
    state.nodes.push(makeNode(key(round, i), 'group', round, i));
    fed.push([key(round, i), x, y]);
  });
  if (bye) {
    state.nodes.push(makeNode(key(round, pairs.length), 'group', round, pairs.length));
    fed.push([key(round, pairs.length), bye, null]);
  }
  for (const [k, x, y] of fed) {
    feed(state, { key: k, slot: 'a' }, x);
    feed(state, { key: k, slot: 'b' }, y);
  }
}

/** Current standings order (points, Buchholz, ...), seed order breaking exact ties. */
function rankOrder(state: BracketState): string[] {
  const place = new Map(swiss.standings(state).map((s) => [s.entryId, s.place]));
  const seed = new Map(state.entries.map((e, i) => [e, i]));
  return [...state.entries].sort(
    (x, y) => place.get(x)! - place.get(y)! || seed.get(x)! - seed.get(y)!,
  );
}

const pairKey = (x: string, y: string): string => (x < y ? `${x}|${y}` : `${y}|${x}`);

function metPairs(state: BracketState): Set<string> {
  const met = new Set<string>();
  for (const n of state.nodes) if (n.a && n.b) met.add(pairKey(n.a, n.b));
  return met;
}

/**
 * Pair down the ranking: each player takes the highest-ranked opponent they have not met,
 * backtracking when the rest of the field cannot be paired. Null if no rematch-free
 * pairing exists (or the search runs too long).
 */
export function pairAvoidingRematches(
  field: string[],
  met: Set<string>,
): [string, string][] | null {
  let steps = 0;
  const go = (rest: string[]): [string, string][] | null => {
    if (rest.length === 0) return [];
    if (++steps > MAX_PAIRING_STEPS) return null;
    const [p, ...others] = rest as [string, ...string[]];
    for (let i = 0; i < others.length; i++) {
      const q = others[i]!;
      if (met.has(pairKey(p, q))) continue;
      const sub = go([...others.slice(0, i), ...others.slice(i + 1)]);
      if (sub) return [[p, q], ...sub];
      if (steps > MAX_PAIRING_STEPS) return null;
    }
    return null;
  };
  return go(field);
}

function adjacentPairs(field: string[]): [string, string][] {
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < field.length; i += 2) pairs.push([field[i]!, field[i + 1]!]);
  return pairs;
}

function buchholzOf(state: BracketState, t: ReturnType<typeof tally>): Map<string, number> {
  const b = new Map(state.entries.map((e) => [e, 0]));
  for (const n of state.nodes) {
    if (!n.a || !n.b || !isSettled(n)) continue;
    b.set(n.a, b.get(n.a)! + t.get(n.b)!.points);
    b.set(n.b, b.get(n.b)! + t.get(n.a)!.points);
  }
  return b;
}
