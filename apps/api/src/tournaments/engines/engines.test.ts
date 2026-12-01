import { describe, expect, it } from 'vitest';
import {
  BracketError,
  createBracket,
  decide,
  isComplete,
  pairAvoidingRematches,
  readyNodes,
  standings,
  type BracketState,
  type NodeOutcome,
  type TournamentFormat,
} from './index';

const players = (n: number): string[] => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const seedOf = (id: string): number => Number(id.slice(1));

/** Play every ready node with `pick` until nothing is ready; returns the final state. */
function playOut(
  state: BracketState,
  pick: (a: string, b: string, key: string) => NodeOutcome = (a, b) => ({
    kind: 'win',
    winner: seedOf(a) < seedOf(b) ? a : b,
  }),
): BracketState {
  let s = state;
  for (let guard = 0; guard < 10_000; guard++) {
    const ready = readyNodes(s);
    if (ready.length === 0) return s;
    const n = ready[0]!;
    s = decide(s, n.key, pick(n.a!, n.b!, n.key));
  }
  throw new Error('bracket never finished');
}

const FORMATS: TournamentFormat[] = ['single_elim', 'double_elim', 'round_robin', 'swiss'];

describe.each(FORMATS)('%s', (format) => {
  it.each(Array.from({ length: 32 }, (_, i) => i + 2))('finishes with %i players', (n) => {
    const final = playOut(createBracket(format, players(n), { thirdPlaceMatch: true }));
    expect(isComplete(final)).toBe(true);
    const table = standings(final);
    expect(table).toHaveLength(n);
    expect(new Set(table.map((r) => r.entryId)).size).toBe(n);
    // The favourite always wins, so seed 1 is the only player in first place.
    expect(table.filter((r) => r.place === 1).map((r) => r.entryId)).toEqual(['p1']);
  });

  it('rejects fewer than two players and duplicates', () => {
    expect(() => createBracket(format, ['p1'])).toThrow(BracketError);
    expect(() => createBracket(format, ['p1', 'p1'])).toThrow(BracketError);
  });

  it('does not change the state it is given', () => {
    const s = createBracket(format, players(4));
    const before = JSON.stringify(s);
    const n = readyNodes(s)[0]!;
    decide(s, n.key, { kind: 'win', winner: n.a! });
    expect(JSON.stringify(s)).toBe(before);
  });

  it('refuses a result for a node that is not ready, or a player not in it', () => {
    const s = createBracket(format, players(4));
    const n = readyNodes(s)[0]!;
    const outsider = players(4).find((p) => p !== n.a && p !== n.b)!;
    expect(() => decide(s, n.key, { kind: 'win', winner: outsider })).toThrow(/not playing/);
    const done = decide(s, n.key, { kind: 'win', winner: n.a! });
    expect(() => decide(done, n.key, { kind: 'win', winner: n.a! })).toThrow(/not ready/);
  });
});

describe('single elimination', () => {
  it('seeds 1 and 2 only meet in the final', () => {
    const s = createBracket('single_elim', players(8));
    const r1 = s.nodes.filter((n) => n.round === 1).map((n) => [n.a, n.b]);
    expect(r1).toEqual([
      ['p1', 'p8'],
      ['p4', 'p5'],
      ['p2', 'p7'],
      ['p3', 'p6'],
    ]);
  });

  it('gives byes to the top seeds', () => {
    const s = createBracket('single_elim', players(5));
    const byes = s.nodes.filter((n) => n.status === 'bye').map((n) => n.winner);
    expect(byes.sort()).toEqual(['p1', 'p2', 'p3']);
  });

  it('places 1, 2, 3, 3, then the quarter-final losers', () => {
    const table = standings(playOut(createBracket('single_elim', players(8))));
    expect(table.map((r) => [r.entryId, r.place])).toEqual([
      ['p1', 1],
      ['p2', 2],
      ['p3', 3],
      ['p4', 3],
      ['p5', 5],
      ['p6', 5],
      ['p7', 5],
      ['p8', 5],
    ]);
  });

  it('plays a third-place match when asked', () => {
    const table = standings(
      playOut(createBracket('single_elim', players(8), { thirdPlaceMatch: true })),
    );
    expect(table.slice(0, 4).map((r) => [r.entryId, r.place])).toEqual([
      ['p1', 1],
      ['p2', 2],
      ['p3', 3],
      ['p4', 4],
    ]);
  });

  it('refuses draws', () => {
    const s = createBracket('single_elim', players(4));
    expect(() => decide(s, readyNodes(s)[0]!.key, { kind: 'draw' })).toThrow(/need a winner/);
  });

  it('gives the next opponent a bye when both players forfeit', () => {
    let s = createBracket('single_elim', players(4));
    s = decide(s, 'W1-0', { kind: 'forfeit_both' }); // p1 v p4 both no-show
    s = decide(s, 'W1-1', { kind: 'win', winner: 'p2' });
    expect(s.nodes.find((n) => n.key === 'W2-0')!.status).toBe('bye');
    expect(isComplete(s)).toBe(true);
    const table = standings(s);
    expect(table[0]).toMatchObject({ entryId: 'p2', place: 1 });
  });
});

describe('double elimination', () => {
  it('everyone except the champion loses twice when the favourite wins', () => {
    const final = playOut(createBracket('double_elim', players(8)));
    const table = standings(final);
    expect(table[0]).toMatchObject({ entryId: 'p1', losses: 0 });
    expect(table[1]).toMatchObject({ entryId: 'p2', place: 2, losses: 2 });
    for (const row of table.slice(2)) expect(row.losses).toBe(2);
    expect(final.nodes.find((n) => n.key === 'GF-2')!.status).toBe('void');
  });

  it('plays the grand-final reset when the losers-bracket champion wins', () => {
    const s = playOut(createBracket('double_elim', players(4)), (a, b, key) => ({
      kind: 'win',
      // The underdog wins the first grand final only.
      winner: key === 'GF-1' ? (seedOf(a) > seedOf(b) ? a : b) : seedOf(a) < seedOf(b) ? a : b,
    }));
    const reset = s.nodes.find((n) => n.key === 'GF-2')!;
    expect(reset.status).toBe('done');
    expect(isComplete(s)).toBe(true);
    expect(standings(s)[0]).toMatchObject({ entryId: 'p1', place: 1, losses: 1 });
  });

  it('skips the reset when disabled', () => {
    const s = createBracket('double_elim', players(4), { grandFinalReset: false });
    expect(s.nodes.some((n) => n.key === 'GF-2')).toBe(false);
  });
});

describe('round robin', () => {
  it.each([4, 5, 9])('pairs every two players exactly once (%i players)', (n) => {
    const s = createBracket('round_robin', players(n));
    const pairs = s.nodes.filter((x) => x.a && x.b).map((x) => [x.a, x.b].sort().join('-'));
    expect(pairs).toHaveLength((n * (n - 1)) / 2);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('plays home and away with two legs', () => {
    const s = createBracket('round_robin', players(4), { legs: 2 });
    expect(s.nodes.filter((x) => x.status === 'ready')).toHaveLength(12);
  });

  it('scores 3 for a win and 1 for a draw, and shares a place when fully level', () => {
    const final = playOut(createBracket('round_robin', ['a', 'b', 'c']), () => ({ kind: 'draw' }));
    const table = standings(final);
    expect(table.every((r) => r.points === 2 && r.place === 1)).toBe(true);
  });

  it('breaks a points tie on head-to-head', () => {
    // a beats b, b beats c, c beats a; then a, b, c all beat d. Everyone but d has 6.
    // Head-to-head is level too (3 each); score difference then puts a first.
    const s0 = createBracket('round_robin', ['a', 'b', 'c', 'd']);
    const final = playOut(s0, (x, y) => {
      const order = ['a', 'b', 'c'];
      let winner: string;
      if (x === 'd') winner = y;
      else if (y === 'd') winner = x;
      else winner = order[(order.indexOf(x) + 1) % 3] === y ? x : y;
      const big = winner === 'a' ? 5 : 1;
      return {
        kind: 'win',
        winner,
        score: winner === x ? { a: big, b: 0 } : { a: 0, b: big },
      };
    });
    const table = standings(final);
    expect(table.find((r) => r.entryId === 'd')!.place).toBe(4);
    expect(table[0]!.entryId).toBe('a');
  });
});

describe('swiss', () => {
  it('runs ceil(log2 n) rounds by default and never repeats a pairing when avoidable', () => {
    const final = playOut(createBracket('swiss', players(16)));
    expect(Math.max(...final.nodes.map((n) => n.round))).toBe(4);
    const pairs = final.nodes.filter((n) => n.a && n.b).map((n) => [n.a, n.b].sort().join('-'));
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('gives at most one bye per player with an odd field', () => {
    const final = playOut(createBracket('swiss', players(7), { swissRounds: 5 }));
    const byes = final.nodes.filter((n) => n.status === 'bye').map((n) => n.winner);
    expect(byes).toHaveLength(5);
    expect(new Set(byes).size).toBe(5);
  });

  it('only creates the next round when the current one is finished', () => {
    let s = createBracket('swiss', players(4));
    expect(s.nodes).toHaveLength(2);
    s = decide(s, 'S1-0', { kind: 'win', winner: 'p1' });
    expect(s.nodes).toHaveLength(2);
    s = decide(s, 'S1-1', { kind: 'draw' });
    expect(s.nodes).toHaveLength(4);
  });

  it('backtracks to avoid rematches', () => {
    const met = new Set(['a|b', 'c|d']);
    expect(pairAvoidingRematches(['a', 'b', 'c', 'd'], met)).toEqual([
      ['a', 'c'],
      ['b', 'd'],
    ]);
    expect(pairAvoidingRematches(['a', 'b'], new Set(['a|b']))).toBeNull();
  });

  it('uses Buchholz to split players level on points', () => {
    const final = playOut(createBracket('swiss', players(8)));
    const table = standings(final);
    for (let i = 1; i < table.length; i++) {
      const [prev, cur] = [table[i - 1]!, table[i]!];
      if (prev.points === cur.points && prev.place < cur.place) {
        expect(prev.buchholz!).toBeGreaterThanOrEqual(cur.buchholz!);
      }
    }
  });
});
