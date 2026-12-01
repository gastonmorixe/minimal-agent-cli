/**
 * The queued-message decoration band and the submit-queue navigation
 * overlay of the live-area REPL. Moved out of `repl-live-area.ts` to keep
 * that file under its `max-lines` budget. No behavior change.
 *
 * @module repl-queue-nav
 */

import type { ModeManager } from "@minimal-agent/core/host-kit/modes"
import { formatRestoredMessages } from "./editor/queue-restore.ts"
import type { QueueKeyHandler } from "./editor/types.ts"
import { buildPendingModeChangeDecoration } from "./ui/chrome/mode-change-pending-decoration.ts"
import { buildQueueDecorationLines } from "./ui/chrome/queue-decoration.ts"
import { modeLabelFgOpen } from "./ui/style/mode-prompt.ts"

/** Collaborators from the live-area closure. */
export interface QueueNavDeps {
  /** The submit queue. The nav reads it and removes items from it. */
  queue: Array<{ text: string }>
  modeManager: ModeManager | null
  editor: { setDecorationLines?: (lines: string[]) => void }
  /** Refresh the compact status row (it carries the queued count). */
  refreshCompactGate: () => void
  /** True while a turn runs or a compact job runs. At idle the band is empty. */
  busy: () => boolean
  /** The terminal width for the band. */
  columns: () => number | undefined
  /** A raw user text as the user sees it (chip labels). */
  displayText: (text: string) => string
  /** Save the queue to disk after a mutation. */
  persistQueue: () => void
}

/** The decoration band and the queue navigation of one REPL. */
export interface QueueNav {
  /**
   * Paint the queued-message decoration block between the live-area status
   * row and the editor prompt. Only rendered while a turn is in flight: at
   * idle the main loop drains items immediately, so nothing is queued. The
   * byte-exact layout is in `buildQueueDecorationLines`
   * (`ui/chrome/queue-decoration.ts`).
   */
  renderDecoration(): void
  /**
   * The editor key handler of the overlay. The editor consults it BEFORE its
   * default handling of Up, Down, Enter, Esc and printable keys. It is the
   * single source of truth for "is the overlay open", so when it is closed
   * every key but an opening Up passes straight through (`handled: false`).
   *
   * Gestures (only meaningful while a turn runs, the only time items sit
   * queued):
   *
   * - Up on an empty prompt: 1 item: dequeue it back to the input. More than
   *   1: open the overlay (select the last).
   * - Up and Down (overlay open): move the selection.
   * - `d` or Enter (overlay open): dequeue the selected item to the input.
   * - `x` (overlay open): remove (discard) the selected item.
   * - `k` (overlay open): dequeue ALL to the input (numbered).
   * - Esc (overlay open): close the overlay, queue untouched.
   *
   * Every queue mutation calls `persistQueue()`, so the on-disk `<sid>.queue`
   * snapshot stays in lockstep.
   */
  keyHandler: QueueKeyHandler
  /** Close the overlay. The next turn starts in the plain display. */
  close(): void
}

/** Build the decoration band and the queue navigation of one REPL. */
export function createQueueNav(deps: QueueNavDeps): QueueNav {
  const { queue, modeManager, editor, persistQueue } = deps
  // Selected row in the overlay, or null when it is closed. Read by
  // `renderDecoration` to paint the highlight bar and the action hints.
  let navIndex: number | null = null

  const renderDecoration = (): void => {
    deps.refreshCompactGate()
    if (typeof editor.setDecorationLines !== "function") return
    if (!deps.busy()) {
      // Even when no turn is in flight, a mode toggle made WHILE no turn
      // was running has no pending state to render : the next user submit
      // ships the attachment and `consumePendingAttachment` clears the
      // pending flag in the same tick. So at idle the band is always empty.
      editor.setDecorationLines([])
      return
    }
    const lines: string[] = []
    // Pending mode-change widget (Phase 3 of the mode-system overhaul).
    // Renders only when:
    //   - a ModeManager is wired,
    //   - the active mode differs from `lastAdvertisedModeId`,
    //   - a turn is in flight (`busy()`, this branch).
    // Cleared automatically the instant `consumePendingAttachment`
    // delivers (the next renderDecoration call sees peek === null).
    // Sits ABOVE the queued-user-text widget so the two stacks read
    // top-to-bottom by "salience": mode > queued text.
    if (modeManager != null) {
      const row = buildPendingModeChangeDecoration(
        modeManager.peekPendingAttachment(),
        (id) => (id == null ? "default" : (modeManager.modeById(id)?.label ?? id.toUpperCase())),
        (id) => modeLabelFgOpen(modeManager, id),
      )
      if (row != null) lines.push(row)
    }
    // Clamp / clear the nav selection against the LIVE queue so a
    // mid-turn drain (takeQueuedText) or any out-of-band mutation
    // can't leave a stale or out-of-range highlight.
    if (navIndex !== null) {
      if (queue.length === 0) navIndex = null
      else navIndex = Math.max(0, Math.min(queue.length - 1, navIndex))
    }
    const texts = queue.map((q) => q.text)
    const opt = { selectedIndex: navIndex, cols: deps.columns(), display: deps.displayText }
    for (const ql of buildQueueDecorationLines(texts, opt)) lines.push(ql)
    editor.setDecorationLines(lines)
  }

  const keyHandler: QueueKeyHandler = (key, ctx) => {
    if (key === "ArrowUp") {
      if (navIndex === null) {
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
        navIndex = queue.length - 1
        renderDecoration()
        return { handled: true }
      }
      navIndex = Math.max(0, navIndex - 1)
      renderDecoration()
      return { handled: true }
    }
    // Everything below is overlay-only.
    if (navIndex === null) return { handled: false }
    const idx = Math.max(0, Math.min(queue.length - 1, navIndex))
    switch (key) {
      case "ArrowDown":
        navIndex = Math.min(queue.length - 1, navIndex + 1)
        renderDecoration()
        return { handled: true }
      case "Enter":
      case "d": {
        const item = queue.splice(idx, 1)[0]
        navIndex = null
        persistQueue()
        renderDecoration()
        return { handled: true, buffer: item ? item.text : "" }
      }
      case "x": {
        queue.splice(idx, 1)
        persistQueue()
        if (queue.length === 0) navIndex = null
        else navIndex = Math.min(idx, queue.length - 1)
        renderDecoration()
        return { handled: true }
      }
      case "k": {
        const texts = queue.splice(0).map((q) => q.text)
        navIndex = null
        persistQueue()
        renderDecoration()
        return { handled: true, buffer: formatRestoredMessages(texts) }
      }
      case "Escape":
        navIndex = null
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
    renderDecoration,
    keyHandler,
    close: () => {
      navIndex = null
    },
  }
}
