/**
 * The hold of the typed queue rows after a rewind, and the gate of a stale
 * session. After a "Rewind and stop" or an undo, a typed row waits until the
 * user sends a prompt. A report row still runs.
 *
 * The hold is a skip at the head of the turn loop, not a stopped loop: the
 * loop takes the first row with no mark, at any position. The marks are on
 * the rows, so the queue file keeps them and a restart keeps the hold.
 *
 * @module repl-rewind-hold
 */

import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { originOfItem } from "./repl-origin.ts"

/** Under this width the band shows the short form of the hold text. */
const SHORT_BAND_COLUMNS = 60

/** The `code` of the core error for a session file that another process replaced. */
const STALE_CODE = "rewound_elsewhere"

/** How many `cause` links {@link StaleGate.isStaleError} follows. */
const CAUSE_DEPTH = 5

/** The warning glyph of product strings. */
const WARN = "\u26A0"

/** The notice of a refused send. It shows one time for each process. */
export const STALE_NOTICE = `${WARN} Another process rewound this session. Your text is kept. Resume the session to go on.`

/**
 * True for user input. Only the accepted history edit has host-rendered lines
 * on an expansion. Other command expansions are not typed. A row with no
 * source is typed.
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

const isHeld = (item: ReplQueueItem): boolean => item.held === true

/**
 * True when the session record of the row gets a typed origin: the source
 * `user`, `command` or `expand`, and no inject. This is the rule of the record,
 * not the rule of {@link isTypedItem}: a command expansion with no echo lines
 * is not held, but its record is `expand`, so a report must not join it.
 */
function hasTypedOrigin(item: ReplQueueItem): boolean {
  const { source } = originOfItem(item)
  return source === "user" || source === "command" || source === "expand"
}

/** A slash line or an `ownTurn` row gets its own turn, so no drain takes it. */
const ownsTurn = (item: ReplQueueItem): boolean => item.kind === "command" || item.ownTurn === true

/**
 * Make the hold. It keeps no state of its own: each answer comes from the
 * marks on the rows, so a queue that a restart loaded has the same hold.
 *
 * @returns The hold.
 */
export function createQueueHold(): QueueHold {
  return {
    start(queue) {
      for (const item of queue) {
        if (isTypedItem(item)) item.held = true
      }
    },
    end(queue) {
      for (const item of queue) delete item.held
    },
    nextIndex: (queue) => queue.findIndex((item) => !isHeld(item)),
    takeable(queue, n) {
      const limit = Math.min(queue.length, Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0)
      let count = 0
      let group: boolean | null = null
      while (count < limit) {
        const item = queue[count]
        if (isHeld(item) || ownsTurn(item)) break
        // One user record has one origin: all typed or all not typed.
        const typed = hasTypedOrigin(item)
        if (group !== null && typed !== group) break
        group = typed
        count++
      }
      return count
    },
    bandText(queue, columns) {
      const held = queue.filter(isHeld).length
      if (held === 0) return null
      if (columns < SHORT_BAND_COLUMNS) return `${held} held until your next prompt`
      const noun = held === 1 ? "typed prompt" : "typed prompts"
      return `${held} ${noun} held until your next prompt`
    },
  }
}

/**
 * The band line of a queue that waits because the session is stale.
 *
 * @param count - The number of queue rows that wait.
 * @returns The line for the first row of the queue band.
 */
export function staleBandText(count: number): string {
  const noun = count === 1 ? "prompt" : "prompts"
  return `${WARN} ${count} ${noun} not sent: another process rewound this session`
}

/** True when `err`, or an error in its `cause` chain, has the stale code. */
function hasStaleCode(err: unknown): boolean {
  let current = err
  for (let depth = 0; depth < CAUSE_DEPTH; depth++) {
    if (typeof current !== "object" || current === null) return false
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (code === STALE_CODE) return true
    current = cause
  }
  return false
}

/**
 * Make the stale gate.
 *
 * `blocked` reads the store each time (one `stat`), so it follows the store.
 * An append that failed with the stale code blocks the gate for the life of
 * the process, also when the store says that it is not stale: else the loop
 * takes the same row again and again. A store that throws does not block.
 *
 * @param isStale - Tells if the session file changed in another process.
 * @returns The gate.
 */
export function createStaleGate(isStale: () => boolean): StaleGate {
  let failed = false
  let told = false
  const blocked = (): boolean => {
    if (failed) return true
    try {
      return isStale() === true
    } catch {
      return false
    }
  }
  return {
    blocked,
    notice() {
      if (told || !blocked()) return null
      told = true
      return STALE_NOTICE
    },
    isStaleError(err) {
      if (!hasStaleCode(err)) return false
      failed = true
      return true
    },
  }
}
