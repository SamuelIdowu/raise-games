import {
  assertEntries,
  eliminationStandings,
  feed,
  getNode,
  groupByRank,
  isSettled,
  makeNode,
  nextPow2,
  seedOrder,
} from './core';
import type { Engine } from './engine';
import type { BracketNode, BracketState, FormatConfig, Slot } from './types';

const key = (round: number, pos: number): string => `W${round}-${pos}`;
const THIRD = 'P3';

/**
 * Single elimination. Byes go to the top seeds (the field is padded to a power of two);
 * a player whose opponent never arrives advances without playing.
 */
export const singleElim: Engine = {
  allowsDraw: false,

  create(entries: string[], config: FormatConfig): BracketState {
    assertEntries(entries);
    const size = nextPow2(entries.length);
    const rounds = Math.log2(size);
    const third = Boolean(config.thirdPlaceMatch) && rounds >= 2;
    const nodes: BracketNode[] = [];
    for (let r = 1; r <= rounds; r++) {
      const count = size / 2 ** r;
      for (let i = 0; i < count; i++) {
        const slot: Slot = i % 2 === 0 ? 'a' : 'b';
        nodes.push(
          makeNode(key(r, i), 'winners', r, i, {
            nextWin: r < rounds ? { key: key(r + 1, Math.floor(i / 2)), slot } : null,
            nextLose: third && r === rounds - 1 ? { key: THIRD, slot } : null,
          }),
        );
      }
    }
    if (third) nodes.push(makeNode(THIRD, 'third_place', rounds, 0));

    const state: BracketState = {
      format: 'single_elim',
      config,
      entries: [...entries],
      nodes,
      totalRounds: rounds,
    };
    const order = seedOrder(size);
    for (let i = 0; i < size / 2; i++) {
      feed(state, { key: key(1, i), slot: 'a' }, entries[order[2 * i]! - 1] ?? null);
      feed(state, { key: key(1, i), slot: 'b' }, entries[order[2 * i + 1]! - 1] ?? null);
    }
    return state;
  },

  isComplete(state: BracketState): boolean {
    return state.nodes.every(isSettled);
  },

  standings(state: BracketState) {
    const final = getNode(state, key(state.totalRounds, 0));
    const third = state.nodes.find((n) => n.key === THIRD);
    const groups: string[][] = [];
    const placed = new Set<string>();
    const take = (...ids: (string | null)[]): string[] => {
      const g = ids.filter((e): e is string => !!e && !placed.has(e));
      g.forEach((e) => placed.add(e));
      return g;
    };

    if (isSettled(final)) {
      groups.push(take(final.winner));
      groups.push(take(final.status === 'void' ? null : final.loser));
    }
    if (third && isSettled(third)) {
      groups.push(take(third.winner));
      groups.push(take(third.status === 'void' ? null : third.loser));
    }
    // Everyone else ranks by the round they went out in (later is better).
    const ranks = new Map<string, number>();
    for (const n of state.nodes) {
      if (n.bracket !== 'winners') continue;
      const out = n.status === 'void' ? [n.a, n.b] : n.status === 'done' ? [n.loser] : [];
      for (const e of out) if (e && !placed.has(e)) ranks.set(e, n.round);
    }
    groups.push(...groupByRank(ranks));
    return eliminationStandings(state, groups);
  },
};
