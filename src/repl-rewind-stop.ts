/**
 * The turn stop before a rewind: the abort reason, and the wait until the turn
 * loop no longer owns the history.
 *
 * The turn record closes before the formatter ends and before the rollback.
 * The history is free only at the head of the turn loop. So the wait is for
 * the loop head, not for the close of the record.
 *
 * @module repl-rewind-stop
 */

import type { AbortReason } from "./bus/abort-bus.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import type { QueueHold } from "./repl-rewind-hold.ts"

/** The abort reason of a turn that stops for a rewind or an undo. */
export const REWIND_ABORT = {
  kind: "programmatic",
  tag: "rewind",
} as const satisfies AbortReason

/** The longest wait for the end of the stopped turn, in milliseconds. */
export const REWIND_STOP_LIMIT_MS = 10_000

/** One wait for the end of the turn that owns the history. */
export interface HistorySettled {
  /** Wait `ms` milliseconds maximum. True when {@link HistorySettled.resolve} came in time. */
  wait(ms: number): Promise<boolean>
  /** The turn loop calls it after `turnOwnsHistory = false`. */
  resolve(): void
}

/**
 * What goes back to the user when the act of a stopped turn ends.
 *
 * `text` is the stopped prompt for the editor, or null when nothing goes back:
 * the act worked and the prompt was in the session file, or nobody typed the
 * prompt. `failed` is true when the act removed nothing. Then the model must
 * get the stop mark, and the typed queue rows must wait for the user.
 *
 * `only` splits the failed case when the turn did not stop before the limit.
 * At the end of the act only the hold starts. At the end of the turn the model
 * only gets the mark: a prompt that the user sent in between must run.
 */
export interface StoppedBack {
  text: string | null
  failed: boolean
  only?: "hold" | "mark"
}

/** What {@link putStoppedBack} needs from the live REPL. */
export interface StoppedBackDeps {
  queue: ReplQueueItem[]
  hold: Pick<QueueHold, "start">
  editor: {
    /** Put a text before the draft that an open panel saved. False when no panel saved one. */
    prependToSavedDraft?(text: string): boolean
    setBuffer?(text: string): void
    buffer?(): unknown
  }
  /** Tell the model that the user stopped the turn (`agent.notePreviousTurnAborted`). */
  noteAborted(): void
  persistQueue(): void
  renderDecoration(): void
}

/** The part of the editor that holds the unsent draft. */
export interface DraftEditor {
  buffer?: () => unknown
}

/**
 * The unsent draft of the editor, or "". A fake editor with no real buffer gives "".
 *
 * @param editor - The editor.
 * @returns The draft text.
 */
export function editorDraft(editor: DraftEditor): string {
  const buffer = editor.buffer?.() as { toString?: () => string } | undefined
  if (!buffer || buffer.toString === Object.prototype.toString) return ""
  return buffer.toString?.() ?? ""
}

/**
 * Finish the stop of a turn after its act ended. After a failed act the model
 * gets the stop mark and the typed queue rows are held, because the act sent
 * nothing. The text of the stopped prompt goes before the draft: the draft
 * that an open panel saved, or else the draft in the editor.
 *
 * @param deps - The queue, the hold, the editor and the repaint.
 * @param back - What the guard reported.
 */
export function putStoppedBack(deps: StoppedBackDeps, back: StoppedBack): void {
  if (back.failed) {
    if (back.only !== "hold") deps.noteAborted()
    if (back.only !== "mark") deps.hold.start(deps.queue)
  }
  if (back.text !== null && deps.editor.prependToSavedDraft?.(back.text) !== true) {
    const parts = [back.text, editorDraft(deps.editor)]
    deps.editor.setBuffer?.(parts.filter((t) => t.length > 0).join("\n"))
  }
  deps.persistQueue()
  deps.renderDecoration()
}

/**
 * Make the wait. A `resolve` ends each wait that is open at that moment. A
 * `resolve` before a `wait` does not count: the caller waits for the next
 * loop head, so an older loop head is not an answer.
 *
 * @returns The wait.
 */
export function createHistorySettled(): HistorySettled {
  const open = new Set<(settled: boolean) => void>()
  return {
    wait(ms) {
      return new Promise<boolean>((resolve) => {
        const finish = (settled: boolean): void => {
          clearTimeout(timer)
          open.delete(finish)
          resolve(settled)
        }
        const timer = setTimeout(() => finish(false), Math.max(0, ms))
        open.add(finish)
      })
    },
    resolve() {
      for (const finish of [...open]) finish(true)
    },
  }
}
