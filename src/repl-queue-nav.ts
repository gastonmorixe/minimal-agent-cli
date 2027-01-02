/**
 * The submit-queue navigation overlay of the live REPL. Moved out of
 * `repl-live-area.ts` for its `max-lines` budget, with no change of behavior.
 *
 * The editor consults the handler BEFORE its default handling of ↑ / ↓ /
 * Enter / Esc / printable keys. The selection is the single source of truth
 * for "is the overlay open". While it is closed, every key but an opening ↑
 * passes straight through (`handled: false`).
 *
 * Gestures:
 *   ↑ on an empty prompt      → 1 item: dequeue it back to the input;
 *                                more items: open the overlay (select last)
 *   ↑ / ↓ (overlay open)      → move the selection
 *   d / Enter (overlay open)  → dequeue the selected item to the input
 *   x (overlay open)          → remove (discard) the selected item
 *   k (overlay open)          → dequeue ALL to the input (numbered)
 *   Esc (overlay open)        → close the overlay, queue untouched
 *
 * Every queue mutation saves the queue, so the on-disk `<sid>.queue` snapshot
 * stays in lockstep (a dequeue clears it from persistence).
 *
 * @module repl-queue-nav
 */

import { formatRestoredMessages } from "./editor/queue-restore.ts"
import type { QueueKeyHandler } from "./editor/types.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"

/** Collaborators from the live-area closure. */
export interface QueueNavDeps {
  queue: ReplQueueItem[]
  persistQueue(): void
  renderDecoration(): void
  writeNoticeLines(lines: string[]): void
  /** True from the dequeue of a prompt to the start of its run. */
  turnOpening(): boolean
}

/** The overlay state and its key handler. */
export interface QueueNav {
  /** The selected row, clamped against the live queue, or null when the overlay is closed. */
  selected(): number | null
  /** Close the overlay. It does not repaint. */
  close(): void
  /** Call it after the row at `index` was removed: save, move the selection, repaint. */
  drop(index: number, notice?: string): void
  handler: QueueKeyHandler
}

/**
 * Make the queue navigation.
 *
 * @param deps - The live-area collaborators.
 * @returns The navigation, closed.
 */
export function createQueueNav(deps: QueueNavDeps): QueueNav {
  const { queue, persistQueue, renderDecoration, writeNoticeLines, turnOpening } = deps
  let index: number | null = null

  const drop = (removed: number, notice?: string): void => {
    persistQueue()
    if (index !== null && index > removed) index--
    renderDecoration()
    if (notice) writeNoticeLines([notice])
  }

  const handler: QueueKeyHandler = (key, ctx) => {
    // The queue is stable while a turn opens: no hidden navigation then.
    if (turnOpening()) return { handled: false }
    if (key === "ArrowUp") {
      if (index === null) {
        // Opening gesture: only from an empty prompt with the cursor at
        // the top, so ↑ inside a draft still moves the cursor / recalls
        // history.
        if (!ctx.atTop || ctx.buffer.length > 0) return { handled: false }
        if (queue.length === 0) return { handled: false }
        if (queue.length === 1) {
          const item = queue.shift()
          persistQueue()
          renderDecoration()
          return { handled: true, buffer: item ? item.text : "" }
        }
        // >1: open the overlay on the most-recently-queued (bottom) row,
        // matching the "↑ = reach back" mental model.
        index = queue.length - 1
        renderDecoration()
        return { handled: true }
      }
      index = Math.max(0, index - 1)
      renderDecoration()
      return { handled: true }
    }
    // Everything below is overlay-only.
    if (index === null) return { handled: false }
    const at = Math.max(0, Math.min(queue.length - 1, index))
    switch (key) {
      case "ArrowDown":
        index = Math.min(queue.length - 1, index + 1)
        renderDecoration()
        return { handled: true }
      case "Enter":
      case "d": {
        const item = queue.splice(at, 1)[0]
        index = null
        persistQueue()
        renderDecoration()
        return { handled: true, buffer: item ? item.text : "" }
      }
      case "x": {
        const job = queue.splice(at, 1)[0]?.schedule
        drop(at, job && `${job.id}: discarded pending check. Timer unchanged.`)
        return { handled: true }
      }
      case "k": {
        const texts = queue.splice(0).map((q) => q.text)
        index = null
        persistQueue()
        renderDecoration()
        return { handled: true, buffer: formatRestoredMessages(texts) }
      }
      case "Escape":
        index = null
        renderDecoration()
        return { handled: true }
      default:
        // Any other printable while open: swallow so the overlay stays
        // modal (the hint row teaches the real keys). Of the control keys,
        // only Backspace/Delete on an empty prompt reach this handler (the
        // mode-clear gesture). Swallowing them blocks the clear.
        return { handled: true }
    }
  }

  return {
    selected() {
      // A mid-turn drain or another change of the queue must not leave a
      // stale or out-of-range highlight.
      if (index !== null) {
        index = queue.length === 0 ? null : Math.max(0, Math.min(queue.length - 1, index))
      }
      return index
    },
    close() {
      index = null
    },
    drop,
    handler,
  }
}
