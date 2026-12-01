import { getNode, propagate } from './core';
import { doubleElim } from './double-elim';
import type { Engine } from './engine';
import { roundRobin } from './round-robin';
import { singleElim } from './single-elim';
import { swiss } from './swiss';
import {
  BracketError,
  type BracketNode,
  type BracketState,
  type FormatConfig,
  type NodeOutcome,
  type Standing,
  type TournamentFormat,
} from './types';

export * from './types';
export { defaultSwissRounds, pairAvoidingRematches } from './swiss';

const ENGINES: Record<TournamentFormat, Engine> = {
  single_elim: singleElim,
  double_elim: doubleElim,
  round_robin: roundRobin,
  swiss,
};

export const engineFor = (format: TournamentFormat): Engine => ENGINES[format];

/** Build a bracket. `entries` must be in seed order (seed 1 first). */
export function createBracket(
  format: TournamentFormat,
  entries: string[],
  config: FormatConfig = {},
): BracketState {
  return ENGINES[format].create(entries, config);
}

/**
 * Record the outcome of a ready node and return the new state (the input is not changed).
 * Winners and losers move down the bracket; Swiss pairs the next round when one finishes.
 */
export function decide(state: BracketState, nodeKey: string, outcome: NodeOutcome): BracketState {
  const engine = ENGINES[state.format];
  const next = structuredClone(state);
  const node = getNode(next, nodeKey);
  if (node.status !== 'ready') {
    throw new BracketError('node_not_ready', `Node ${nodeKey} is ${node.status}, not ready`);
  }
  const elimination = !engine.allowsDraw;

  if (outcome.kind === 'win') {
    if (outcome.winner !== node.a && outcome.winner !== node.b) {
      throw new BracketError('not_in_node', `${outcome.winner} is not playing in ${nodeKey}`);
    }
    node.winner = outcome.winner;
    node.loser = outcome.winner === node.a ? node.b : node.a;
    node.score = outcome.score ?? null;
    node.status = 'done';
  } else if (outcome.kind === 'draw') {
    if (elimination) {
      throw new BracketError('draw_not_allowed', 'Elimination matches need a winner');
    }
    node.draw = true;
    node.score = outcome.score ?? null;
    node.status = 'done';
  } else {
    // Both no-shows. In an elimination bracket neither advances (the next opponent gets a
    // bye); in round robin and Swiss both take a loss.
    node.forfeitBoth = true;
    node.status = elimination ? 'void' : 'done';
  }

  if (elimination) {
    const winner = node.winner;
    const loser = node.loser;
    // A void node sends nobody on; propagate reads winner/loser from the node.
    if (node.status === 'void') {
      node.winner = null;
      node.loser = null;
    }
    propagate(next, node, engine.onSettle);
    if (node.status === 'void') {
      // Keep who played for standings: both are out.
      node.winner = winner;
      node.loser = loser;
    }
  } else {
    engine.onSettle?.(next, node);
  }
  engine.advance?.(next);
  return next;
}

/** Nodes with both players known and no result yet: each needs a real match. */
export function readyNodes(state: BracketState): BracketNode[] {
  return state.nodes.filter((n) => n.status === 'ready');
}

export function isComplete(state: BracketState): boolean {
  return ENGINES[state.format].isComplete(state);
}

export function standings(state: BracketState): Standing[] {
  return ENGINES[state.format].standings(state);
}

export function allowsDraw(format: TournamentFormat): boolean {
  return ENGINES[format].allowsDraw;
}
