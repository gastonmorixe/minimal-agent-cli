/**
 * The turn stop before a rewind: the abort reason, and the wait until the turn
 * loop no longer owns the history.
 *
 * Wave 0: {@link createHistorySettled} is a stub. WP-L5 writes the code.
 *
 * @module repl-rewind-stop
 */

import type { AbortReason } from "./bus/abort-bus.ts"

/** The abort reason of a turn that stops for a rewind or an undo. */
export const REWIND_ABORT = {
  kind: "programmatic",
  tag: "rewind",
} as const satisfies AbortReason

/** One wait for the end of the turn that owns the history. */
export interface HistorySettled {
  /** Wait `ms` milliseconds maximum. True when {@link HistorySettled.resolve} came in time. */
  wait(ms: number): Promise<boolean>
  /** The turn loop calls it after `turnOwnsHistory = false`. */
  resolve(): void
}

/**
 * Make the wait. Wave 0 stub: `wait` gives false at once, as for a limit that
 * ended, so no caller can take the history for settled.
 *
 * @returns The wait.
 */
export function createHistorySettled(): HistorySettled {
  return {
    wait: () => Promise.resolve(false),
    resolve() {},
  }
}
