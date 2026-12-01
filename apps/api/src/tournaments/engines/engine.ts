import type { SettleHook } from './core';
import type { BracketState, FormatConfig, Standing } from './types';

/** One bracket format. All functions are pure apart from mutating the state they are given. */
export interface Engine {
  /** Round robin and Swiss score draws; elimination brackets need a winner. */
  allowsDraw: boolean;
  /** Build the bracket from entries in seed order. */
  create(entries: string[], config: FormatConfig): BracketState;
  /** Runs each time a node settles (e.g. the double-elimination grand-final reset). */
  onSettle?: SettleHook;
  /** Runs after every decision (e.g. Swiss pairs the next round once a round is complete). */
  advance?(state: BracketState): void;
  isComplete(state: BracketState): boolean;
  /** Current standings; final once `isComplete`. */
  standings(state: BracketState): Standing[];
}
