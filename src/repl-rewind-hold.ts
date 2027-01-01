/**
 * The hold of the typed queue rows after a rewind, and the gate of a stale
 * session. After a "Rewind and stop" or an undo, a typed row waits until the
 * user sends a prompt. A report row still runs.
 *
 * Wave 0: {@link createQueueHold} and {@link createStaleGate} are stubs that
 * keep the behavior of today. WP-L5 writes the code.
 *
 * @module repl-rewind-hold
 */

import type { ReplQueueItem } from "./repl-compact-wiring.ts"

/**
 * True for user input. Only the accepted history edit has host-rendered lines
 * on an expansion. Other command expansions are not typed. A row with no
 * source is typed. It is the same rule as `isTyped` in `repl-turn-record.ts`.
 *
 * @param item - The queue row.
 * @returns True when the user typed the text of the row.
 */
export function isTypedItem(item: ReplQueueItem): boolean {
  if (item.kind === "command" || item.ownTurn === true || item.injectSource !== undefined) {
    return false
  }
  if (item.source === "expand") return item.commitLines.length > 0
  return item.source === undefined || item.source === "user" || item.source === "command"
}

/** The hold of one live REPL. The marks are on the rows (`held`). */
export interface QueueHold {
  /** Set `held: true` on each typed row. */
  start(queue: ReplQueueItem[]): void
  /** Remove each mark. `enqueuePrompt` calls it for a prompt of the user. */
  end(queue: ReplQueueItem[]): void
  /** The index of the first row with no mark, or -1. */
  nextIndex(queue: readonly ReplQueueItem[]): number
  /** For the mid-turn drain: the count of leading rows with no mark and one origin group, `n` maximum. */
  takeable(queue: readonly ReplQueueItem[], n: number): number
  /** The text of the queue band while rows are held, or null. */
  bandText(queue: readonly ReplQueueItem[], columns: number): string | null
}

/** The gate of a session file that another process changed with a rewind. */
export interface StaleGate {
  /** True when no prompt may start. */
  blocked(): boolean
  /** The notice for the user. It gives the text one time, then null. */
  notice(): string | null
  /** True when an append failed because the file is not the same file. */
  isStaleError(err: unknown): boolean
}

/**
 * Make the hold. Wave 0 stub: it marks no row.
 *
 * @returns The hold.
 */
export function createQueueHold(): QueueHold {
  return {
    start() {},
    end() {},
    nextIndex: (queue) => (queue.length > 0 ? 0 : -1),
    takeable: (_queue, n) => n,
    bandText: () => null,
  }
}

/**
 * Make the stale gate. Wave 0 stub: it never blocks.
 *
 * @param _isStale - Tells if the session file changed in another process.
 * @returns The gate.
 */
export function createStaleGate(_isStale: () => boolean): StaleGate {
  return {
    blocked: () => false,
    notice: () => null,
    isStaleError: () => false,
  }
}
