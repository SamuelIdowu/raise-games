/**
 * Stage 3 bracket engine types. The engine is pure: a tournament's whole bracket is one
 * JSON-serialisable `BracketState`, stored on the tournament row and changed only through
 * `decide()` (engines/index.ts). The service maps ready nodes to real 1v1 matches.
 */

export type TournamentFormat = 'single_elim' | 'double_elim' | 'round_robin' | 'swiss';

export type BracketName = 'winners' | 'losers' | 'grand_final' | 'third_place' | 'group';

export type Slot = 'a' | 'b';

export interface NodeLink {
  key: string;
  slot: Slot;
}

/**
 * - waiting: at least one slot is not fed yet
 * - ready:   both players known, a match should be played
 * - done:    decided by a result (win, draw, or both forfeited in round robin / Swiss)
 * - bye:     only one player arrived; they advance without playing
 * - void:    nobody arrived, or both players forfeited in an elimination bracket
 */
export type NodeStatus = 'waiting' | 'ready' | 'done' | 'bye' | 'void';

export interface NodeScore {
  a: number;
  b: number;
}

export interface BracketNode {
  key: string;
  bracket: BracketName;
  round: number;
  position: number;
  a: string | null;
  b: string | null;
  aFed: boolean;
  bFed: boolean;
  status: NodeStatus;
  winner: string | null;
  loser: string | null;
  draw: boolean;
  /** Both players forfeited (no-shows at a round deadline). */
  forfeitBoth: boolean;
  score: NodeScore | null;
  nextWin: NodeLink | null;
  nextLose: NodeLink | null;
}

export interface FormatConfig {
  /** single_elim: play a match for 3rd place between the semi-final losers. */
  thirdPlaceMatch?: boolean;
  /** double_elim: a second grand final when the losers-bracket champion wins the first. Default true. */
  grandFinalReset?: boolean;
  /** round_robin: 1 = everyone plays once, 2 = home and away. Default 1. */
  legs?: 1 | 2;
  /** swiss: number of rounds. Default ceil(log2(players)). */
  swissRounds?: number;
  /** round_robin / swiss points. Defaults 3 / 1. */
  pointsWin?: number;
  pointsDraw?: number;
}

export interface BracketState {
  format: TournamentFormat;
  config: FormatConfig;
  /** Entry ids in seed order (seed 1 first). */
  entries: string[];
  nodes: BracketNode[];
  /** swiss: rounds the event will run; other formats: total rounds created. */
  totalRounds: number;
}

export type NodeOutcome =
  | { kind: 'win'; winner: string; score?: NodeScore }
  | { kind: 'draw'; score?: NodeScore }
  | { kind: 'forfeit_both' };

export interface Standing {
  entryId: string;
  /** 1-based. Tied entries share a place; the next place skips (1, 2, 3, 3, 5). */
  place: number;
  wins: number;
  losses: number;
  draws: number;
  /** round_robin / swiss only. */
  points?: number;
  /** swiss only: sum of opponents' points. */
  buchholz?: number;
  scoreDiff: number;
}

export class BracketError extends Error {
  constructor(
    readonly code:
      | 'too_few_entries'
      | 'duplicate_entry'
      | 'unknown_node'
      | 'node_not_ready'
      | 'not_in_node'
      | 'draw_not_allowed',
    message: string,
  ) {
    super(message);
    this.name = 'BracketError';
  }
}
