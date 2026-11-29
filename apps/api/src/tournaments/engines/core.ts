import {
  BracketError,
  type BracketName,
  type BracketNode,
  type BracketState,
  type NodeLink,
  type Standing,
} from './types';

export function makeNode(
  key: string,
  bracket: BracketName,
  round: number,
  position: number,
  links: { nextWin?: NodeLink | null; nextLose?: NodeLink | null } = {},
): BracketNode {
  return {
    key,
    bracket,
    round,
    position,
    a: null,
    b: null,
    aFed: false,
    bFed: false,
    status: 'waiting',
    winner: null,
    loser: null,
    draw: false,
    forfeitBoth: false,
    score: null,
    nextWin: links.nextWin ?? null,
    nextLose: links.nextLose ?? null,
  };
}

export function nodeMap(state: BracketState): Map<string, BracketNode> {
  return new Map(state.nodes.map((n) => [n.key, n]));
}

export function getNode(state: BracketState, key: string): BracketNode {
  const node = state.nodes.find((n) => n.key === key);
  if (!node) throw new BracketError('unknown_node', `No bracket node ${key}`);
  return node;
}

export function assertEntries(entries: string[], min = 2): void {
  if (entries.length < min) {
    throw new BracketError('too_few_entries', `Need at least ${min} players`);
  }
  if (new Set(entries).size !== entries.length) {
    throw new BracketError('duplicate_entry', 'A player is entered twice');
  }
}

export const isSettled = (n: BracketNode): boolean =>
  n.status === 'done' || n.status === 'bye' || n.status === 'void';

/** Called whenever a node reaches done / bye / void. */
export type SettleHook = (state: BracketState, node: BracketNode) => void;

/**
 * Put a player (or nobody, for a bye or a void upstream) into a slot, then settle the
 * node if both slots are now fed. Settling propagates down the links.
 */
export function feed(
  state: BracketState,
  link: NodeLink | null,
  entry: string | null,
  onSettle?: SettleHook,
): void {
  if (!link) return;
  const node = getNode(state, link.key);
  if (link.slot === 'a') {
    node.a = entry;
    node.aFed = true;
  } else {
    node.b = entry;
    node.bFed = true;
  }
  settleIfFed(state, node, onSettle);
}

export function settleIfFed(state: BracketState, node: BracketNode, onSettle?: SettleHook): void {
  if (node.status !== 'waiting' || !node.aFed || !node.bFed) return;
  if (node.a && node.b) {
    node.status = 'ready';
    return;
  }
  const only = node.a ?? node.b;
  if (only) {
    node.status = 'bye';
    node.winner = only;
    propagate(state, node, onSettle);
  } else {
    node.status = 'void';
    propagate(state, node, onSettle);
  }
}

/** Send a settled node's winner and loser (null for byes and voids) down its links. */
export function propagate(state: BracketState, node: BracketNode, onSettle?: SettleHook): void {
  onSettle?.(state, node);
  feed(state, node.nextWin, node.winner, onSettle);
  feed(state, node.nextLose, node.loser, onSettle);
}

/** Smallest power of two >= n. */
export function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/**
 * Standard seeded bracket order: seed 1 and 2 can only meet in the final.
 * size 8 → [1, 8, 4, 5, 2, 7, 3, 6].
 */
export function seedOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const len = order.length * 2;
    order = order.flatMap((s) => [s, len + 1 - s]);
  }
  return order;
}

interface Tally {
  wins: number;
  losses: number;
  draws: number;
  points: number;
  scoreDiff: number;
}

/** Wins, losses, draws and points from every decided node (byes count only when told). */
export function tally(
  state: BracketState,
  opts: { pointsWin: number; pointsDraw: number; byeIsWin: boolean },
): Map<string, Tally> {
  const t = new Map<string, Tally>(
    state.entries.map((e) => [e, { wins: 0, losses: 0, draws: 0, points: 0, scoreDiff: 0 }]),
  );
  const row = (e: string): Tally => t.get(e)!;
  for (const n of state.nodes) {
    if (n.status === 'bye' && opts.byeIsWin && n.winner) {
      row(n.winner).wins += 1;
      row(n.winner).points += opts.pointsWin;
      continue;
    }
    if (n.status !== 'done' && n.status !== 'void') continue;
    if (!n.a || !n.b) continue;
    if (n.forfeitBoth) {
      row(n.a).losses += 1;
      row(n.b).losses += 1;
      continue;
    }
    if (n.score) {
      row(n.a).scoreDiff += n.score.a - n.score.b;
      row(n.b).scoreDiff += n.score.b - n.score.a;
    }
    if (n.draw) {
      row(n.a).draws += 1;
      row(n.b).draws += 1;
      row(n.a).points += opts.pointsDraw;
      row(n.b).points += opts.pointsDraw;
    } else if (n.winner && n.loser) {
      row(n.winner).wins += 1;
      row(n.winner).points += opts.pointsWin;
      row(n.loser).losses += 1;
    }
  }
  return t;
}

/**
 * Turn an ordered list of tie groups (best first) into places: everyone in a group shares
 * the place, and the next group's place skips past them (1, 2, 3, 3, 5).
 */
export function placesFromGroups(groups: string[][]): Map<string, number> {
  const places = new Map<string, number>();
  let place = 1;
  for (const group of groups) {
    if (group.length === 0) continue;
    for (const e of group) places.set(e, place);
    place += group.length;
  }
  return places;
}

/** Build standings rows for elimination formats from places and a win/loss tally. */
export function eliminationStandings(state: BracketState, groups: string[][]): Standing[] {
  const places = placesFromGroups(groups);
  const t = tally(state, { pointsWin: 0, pointsDraw: 0, byeIsWin: false });
  return state.entries
    .map((e) => ({
      entryId: e,
      place: places.get(e) ?? state.entries.length,
      wins: t.get(e)!.wins,
      losses: t.get(e)!.losses,
      draws: 0,
      scoreDiff: t.get(e)!.scoreDiff,
    }))
    .sort(
      (x, y) =>
        x.place - y.place || state.entries.indexOf(x.entryId) - state.entries.indexOf(y.entryId),
    );
}

/** Group entries by a numeric rank (higher is better) into tie groups, best first. */
export function groupByRank(ranks: Map<string, number>): string[][] {
  const byRank = new Map<number, string[]>();
  for (const [e, r] of ranks) {
    const g = byRank.get(r) ?? [];
    g.push(e);
    byRank.set(r, g);
  }
  return [...byRank.entries()].sort((x, y) => y[0] - x[0]).map(([, g]) => g);
}
