import {
  assertEntries,
  eliminationStandings,
  feed,
  groupByRank,
  isSettled,
  makeNode,
  nextPow2,
  seedOrder,
  type SettleHook,
} from './core';
import type { Engine } from './engine';
import type { BracketNode, BracketState, FormatConfig, NodeLink, Slot } from './types';

const W = (round: number, pos: number): string => `W${round}-${pos}`;
const L = (round: number, pos: number): string => `L${round}-${pos}`;
const GF1 = 'GF-1';
const GF2 = 'GF-2';

const parity = (i: number): Slot => (i % 2 === 0 ? 'a' : 'b');

/**
 * Grand-final reset: if the winners-bracket champion (slot a) wins the first grand final,
 * the event is over and the reset is void. If the losers-bracket champion wins, both have
 * one loss and they play again.
 */
const onSettle: SettleHook = (state, node) => {
  if (node.key !== GF1) return;
  const reset = state.nodes.find((n) => n.key === GF2);
  if (!reset || reset.status !== 'waiting') return;
  if (node.status === 'done' && node.winner && node.winner === node.b) {
    reset.a = node.a;
    reset.b = node.b;
    reset.aFed = true;
    reset.bFed = true;
    reset.status = 'ready';
  } else {
    reset.aFed = true;
    reset.bFed = true;
    reset.status = 'void';
  }
};

/**
 * Double elimination for P = 2^k slots:
 * - winners bracket W1..Wk as in single elimination;
 * - losers bracket L1..L(2k-2). Odd ("minor") rounds pair losers-bracket survivors (L1
 *   pairs the W1 losers); even ("major") rounds add the losers dropping from W(r+1), in
 *   reversed order to delay rematches. Round r of either kind has P / 2^(r+1) matches,
 *   where r = ceil(round / 2);
 * - grand final: winners champion (a) vs losers champion (b), with an optional reset.
 */
export const doubleElim: Engine = {
  allowsDraw: false,
  onSettle,

  create(entries: string[], config: FormatConfig): BracketState {
    assertEntries(entries);
    const size = nextPow2(entries.length);
    const k = Math.log2(size);
    const lbRounds = 2 * (k - 1);
    const reset = config.grandFinalReset !== false;
    const nodes: BracketNode[] = [];

    for (let r = 1; r <= k; r++) {
      const count = size / 2 ** r;
      for (let i = 0; i < count; i++) {
        const nextWin: NodeLink =
          r < k ? { key: W(r + 1, Math.floor(i / 2)), slot: parity(i) } : { key: GF1, slot: 'a' };
        let nextLose: NodeLink;
        if (k === 1) nextLose = { key: GF1, slot: 'b' };
        else if (r === 1) nextLose = { key: L(1, Math.floor(i / 2)), slot: parity(i) };
        else nextLose = { key: L(2 * (r - 1), count - 1 - i), slot: 'b' };
        nodes.push(makeNode(W(r, i), 'winners', r, i, { nextWin, nextLose }));
      }
    }

    for (let j = 1; j <= lbRounds; j++) {
      const r = Math.ceil(j / 2);
      const count = size / 2 ** (r + 1);
      for (let i = 0; i < count; i++) {
        let nextWin: NodeLink;
        if (j % 2 === 1) nextWin = { key: L(j + 1, i), slot: 'a' };
        else if (j === lbRounds) nextWin = { key: GF1, slot: 'b' };
        else nextWin = { key: L(j + 1, Math.floor(i / 2)), slot: parity(i) };
        nodes.push(makeNode(L(j, i), 'losers', j, i, { nextWin }));
      }
    }

    nodes.push(makeNode(GF1, 'grand_final', 1, 0));
    if (reset) nodes.push(makeNode(GF2, 'grand_final', 2, 0));

    const state: BracketState = {
      format: 'double_elim',
      config,
      entries: [...entries],
      nodes,
      totalRounds: k + lbRounds + (reset ? 2 : 1),
    };
    const order = seedOrder(size);
    for (let i = 0; i < size / 2; i++) {
      feed(state, { key: W(1, i), slot: 'a' }, entries[order[2 * i]! - 1] ?? null, onSettle);
      feed(state, { key: W(1, i), slot: 'b' }, entries[order[2 * i + 1]! - 1] ?? null, onSettle);
    }
    return state;
  },

  isComplete(state: BracketState): boolean {
    return state.nodes.every(isSettled);
  },

  standings(state: BracketState) {
    const gf1 = state.nodes.find((n) => n.key === GF1)!;
    const gf2 = state.nodes.find((n) => n.key === GF2);
    const decider = gf2 && gf2.status === 'done' ? gf2 : gf1;
    const groups: string[][] = [];
    const placed = new Set<string>();
    if (isSettled(decider) && decider.status !== 'void' && (!gf2 || isSettled(gf2))) {
      for (const e of [decider.winner, decider.loser]) {
        if (e) {
          groups.push([e]);
          placed.add(e);
        }
      }
    }
    // Losers-bracket exits rank by round (later is better); a void winners-bracket node
    // (both forfeited) ranks below every losers-bracket exit.
    const ranks = new Map<string, number>();
    for (const n of state.nodes) {
      let out: (string | null)[] = [];
      if (n.status === 'void') out = [n.a, n.b];
      else if (n.status === 'done' && n.bracket === 'losers') out = [n.loser];
      else if (n.status === 'done' && n.bracket === 'grand_final') {
        // The first grand final's loser is not out when a reset follows.
        const resetFollows = n.key === GF1 && gf2 && gf2.status !== 'void';
        out = resetFollows ? [] : [n.loser];
      }
      const rank =
        n.bracket === 'losers' ? n.round : n.bracket === 'grand_final' ? 1000 + n.round : 0;
      for (const e of out)
        if (e && !placed.has(e)) ranks.set(e, Math.max(ranks.get(e) ?? -1, rank));
    }
    groups.push(...groupByRank(ranks));
    return eliminationStandings(state, groups);
  },
};
