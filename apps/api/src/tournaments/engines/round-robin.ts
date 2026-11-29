import { assertEntries, feed, isSettled, makeNode, placesFromGroups, tally } from './core';
import type { Engine } from './engine';
import type { BracketNode, BracketState, FormatConfig, Standing } from './types';

const key = (round: number, pos: number): string => `R${round}-${pos}`;

export const POINTS_WIN = 3;
export const POINTS_DRAW = 1;

/**
 * Circle-method schedule: everyone meets everyone once per leg. With an odd field, one
 * player sits out each round (a bye, worth no points).
 */
export const roundRobin: Engine = {
  allowsDraw: true,

  create(entries: string[], config: FormatConfig): BracketState {
    assertEntries(entries);
    const legs = config.legs === 2 ? 2 : 1;
    let ring: (string | null)[] = entries.length % 2 === 0 ? [...entries] : [...entries, null];
    const n = ring.length;
    const perLeg = n - 1;
    const pairings: [string | null, string | null][][] = [];
    for (let r = 0; r < perLeg; r++) {
      const round: [string | null, string | null][] = [];
      for (let i = 0; i < n / 2; i++) {
        // Alternate who is listed first so nobody is always "home".
        const x = ring[i] ?? null;
        const y = ring[n - 1 - i] ?? null;
        round.push(r % 2 === 0 ? [x, y] : [y, x]);
      }
      pairings.push(round);
      ring = [ring[0] ?? null, ring[n - 1] ?? null, ...ring.slice(1, n - 1)];
    }
    if (legs === 2) {
      for (let r = 0; r < perLeg; r++) pairings.push(pairings[r]!.map(([x, y]) => [y, x]));
    }

    const nodes: BracketNode[] = [];
    pairings.forEach((round, r) =>
      round.forEach((_, i) => nodes.push(makeNode(key(r + 1, i), 'group', r + 1, i))),
    );
    const state: BracketState = {
      format: 'round_robin',
      config,
      entries: [...entries],
      nodes,
      totalRounds: pairings.length,
    };
    pairings.forEach((round, r) =>
      round.forEach(([x, y], i) => {
        feed(state, { key: key(r + 1, i), slot: 'a' }, x);
        feed(state, { key: key(r + 1, i), slot: 'b' }, y);
      }),
    );
    return state;
  },

  isComplete(state: BracketState): boolean {
    return state.nodes.every(isSettled);
  },

  standings(state: BracketState): Standing[] {
    const pointsWin = state.config.pointsWin ?? POINTS_WIN;
    const pointsDraw = state.config.pointsDraw ?? POINTS_DRAW;
    const t = tally(state, { pointsWin, pointsDraw, byeIsWin: false });

    // Points first; players level on points are split by points in the games between
    // them, then score difference, then wins. Still level means a shared place.
    const byPoints = new Map<number, string[]>();
    for (const e of state.entries) {
      const p = t.get(e)!.points;
      byPoints.set(p, [...(byPoints.get(p) ?? []), e]);
    }
    const groups: string[][] = [];
    for (const [, level] of [...byPoints.entries()].sort((x, y) => y[0] - x[0])) {
      groups.push(...splitLevel(state, level, t, pointsWin, pointsDraw));
    }
    const places = placesFromGroups(groups);
    return groups.flat().map((e) => ({
      entryId: e,
      place: places.get(e)!,
      wins: t.get(e)!.wins,
      losses: t.get(e)!.losses,
      draws: t.get(e)!.draws,
      points: t.get(e)!.points,
      scoreDiff: t.get(e)!.scoreDiff,
    }));
  },
};

function splitLevel(
  state: BracketState,
  level: string[],
  t: ReturnType<typeof tally>,
  pointsWin: number,
  pointsDraw: number,
): string[][] {
  if (level.length === 1) return [level];
  const inLevel = new Set(level);
  const h2h = new Map(level.map((e) => [e, 0]));
  for (const n of state.nodes) {
    if (n.status !== 'done' || !n.a || !n.b || n.forfeitBoth) continue;
    if (!inLevel.has(n.a) || !inLevel.has(n.b)) continue;
    if (n.draw) {
      h2h.set(n.a, h2h.get(n.a)! + pointsDraw);
      h2h.set(n.b, h2h.get(n.b)! + pointsDraw);
    } else if (n.winner) {
      h2h.set(n.winner, h2h.get(n.winner)! + pointsWin);
    }
  }
  const sig = (e: string): string =>
    [h2h.get(e)!, t.get(e)!.scoreDiff, t.get(e)!.wins]
      .map((v) => String(v + 1e6).padStart(10, '0'))
      .join('|');
  const bySig = new Map<string, string[]>();
  for (const e of level) bySig.set(sig(e), [...(bySig.get(sig(e)) ?? []), e]);
  return [...bySig.entries()].sort((x, y) => (x[0] < y[0] ? 1 : -1)).map(([, g]) => g);
}
