/**
 * The record of one open turn of the live REPL, and what an abort puts back
 * into the editor. Kept out of `repl-live-area.ts` (its `max-lines` budget).
 *
 * A turn opens when its prompt leaves the queue. It closes when the turn
 * ends, halts or aborts. In between, ESC and Ctrl+C reach the turn through
 * the abort bus, also while the `turn.willStart` hooks run.
 *
 * @module repl-turn-record
 */

import { parseCommandLine } from "@minimal-agent/core/host-kit/command-registry"
import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"
import type { Message } from "@minimal-agent/core/sdk/messages"
import type { AbortBus, AbortReason } from "./bus/abort-bus.ts"
import { formatRestoredMessages } from "./editor/queue-restore.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { CONTEXT_STILL_FULL_TEXT } from "./startup/core-text.ts"
import { c, formatAbortedEcho } from "./ui/style/ansi.ts"

/**
 * Keep a history cut and a live turn mutually exclusive. The provider calls
 * afterCommit only on success, so the command owns release on every path.
 */
export class HistoryEditGuard {
  private committing = false
  private prepared: { core: AgentCore; messages: Message[] } | null = null

  /** Block dequeue until the edit queues its replacement or reports failure. */
  active(): boolean {
    return this.committing
  }

  /** Only the matching dispatch may release the guard. */
  async dispatch(text: string, run: () => Promise<void>, wake: () => void): Promise<void> {
    const command = parseCommandLine(text)
    if (command?.name !== "history-edit" || !/^commit(?:\s|$)/.test(command.argv)) return run()
    if (this.committing) return
    this.committing = true
    try {
      await run()
    } finally {
      this.prepared = null
      this.committing = false
      wake()
    }
  }

  /** Check at the last host boundary before the provider changes the file. */
  prepare(busy: boolean, core: AgentCore | undefined, messages: Message[]): void {
    if (busy) throw new Error("Wait for the current turn to finish before rewinding.")
    if (!this.committing || this.prepared) throw new Error("No pending history edit to prepare.")
    if (!core)
      throw new Error("history edit reset is unavailable without an active persisted session")
    this.prepared = { core, messages }
  }

  /** Replace memory only after the durable cut. */
  apply(): boolean {
    if (!this.prepared) return false
    this.prepared.core.replaceMessages(this.prepared.messages)
    this.prepared = null
    return true
  }
}

/** One open turn. The abort listener of the turn writes `aborted` and `modeInterrupt`. */
export interface TurnRecord {
  readonly item: ReplQueueItem
  readonly ctrl: AbortController
  /** True when the abort bus aborted while this record was the open one. */
  aborted: boolean
  /** True when that abort was the programmatic Alt+M mode interrupt, not a user stop. */
  modeInterrupt: boolean
}

/** What the records need: the global abort bus and the editor turn signals. */
export interface TurnRecordDeps {
  abortBus: AbortBus
  editor: { notifyTurnStart?(): void; notifyTurnEnd?(): void }
}

/** The turn records of one live REPL. At most one turn is open. */
export interface TurnRecords {
  /** The open turn, or `null`. */
  current(): TurnRecord | null
  /** Open a turn for `item`: tell the editor, take a new abort controller. Throws when one is open. */
  open(item: ReplQueueItem): TurnRecord
  /**
   * Close a turn. It does nothing for `null` and for a record that is not the
   * open one (a stale record of an earlier turn).
   *
   * @returns True when this call closed the turn.
   */
  close(turn: TurnRecord | null): boolean
}

/**
 * Make the turn records.
 *
 * @param deps - The abort bus and the editor.
 * @returns The records. No turn is open at the start.
 */
export function createTurnRecords(deps: TurnRecordDeps): TurnRecords {
  let open: TurnRecord | null = null
  let detach: () => void = () => {}
  return {
    current: () => open,
    open(item) {
      if (open !== null) throw new Error("a turn is already open")
      deps.editor.notifyTurnStart?.()
      const turn: TurnRecord = {
        item,
        ctrl: deps.abortBus.beginTurn(),
        aborted: false,
        modeInterrupt: false,
      }
      const onAbort = (reason: AbortReason): void => {
        if (open !== turn) return
        turn.aborted = true
        turn.modeInterrupt = reason.kind === "programmatic" && reason.tag === "mode-interrupt"
      }
      deps.abortBus.once("abort", onAbort)
      detach = () => deps.abortBus.off("abort", onAbort)
      open = turn
      return turn
    },
    close(turn) {
      if (turn === null || turn !== open) return false
      open = null
      detach()
      detach = () => {}
      deps.abortBus.endTurn()
      deps.editor.notifyTurnEnd?.()
      return true
    },
  }
}

/**
 * True for user input. Only the accepted history edit has host-rendered
 * lines on an expansion. Other command expansions must stay out of the draft.
 * Items with no source keep the original queue restore behavior.
 */
function isTyped(item: ReplQueueItem): boolean {
  if (item.kind === "command" || item.ownTurn === true || item.injectSource !== undefined) {
    return false
  }
  if (item.source === "expand") return item.commitLines.length > 0
  return item.source === undefined || item.source === "user" || item.source === "command"
}

/** The unsent draft of the editor, or "". A fake editor with no real buffer gives "". */
function draftOf(editor: { buffer?: () => unknown }): string {
  const buffer = editor.buffer?.() as { toString?: () => string } | undefined
  if (!buffer || buffer.toString === Object.prototype.toString) return ""
  return buffer.toString?.() ?? ""
}

/** Restore only the failed submission. Other queued prompts still have their own turns. */
export function restoreFailedPrompt(editor: AbortDeps["editor"], item: ReplQueueItem): void {
  if (!isTyped(item) || !item.text) return
  editor.setBuffer?.([item.text, draftOf(editor)].filter(Boolean).join("\n"))
}

/** What an abort needs: the queue, the editor, and what the echo of the aborted text needs. */
export interface AbortDeps {
  queue: ReplQueueItem[]
  persistQueue: () => void
  editor: { setBuffer?: (text: string) => void; buffer?: () => unknown }
  compositor: { writeStream(chunk: string): void }
  /** A raw typed text as the editor shows it (a paste ref is its chip label). */
  displayText: (text: string) => string
  /** The mode manager, if the agent has modes. */
  modeManager: { active(): { label?: string; id?: string } | null } | null
}

/**
 * Finish an aborted turn for the user. Print the echo of `item.text`, drop the
 * orphan user turn (`rollback`, only when `agent.run` started), then put the
 * typed text back into the editor. The aborted item comes first with its own
 * text (`item.text`, as typed, not a text that a hook changed), then the typed
 * prompts that wait in the queue, then the unsent draft that was in the editor.
 * A command item, an inject and an `ownTurn` item stay in the queue, in order,
 * and run next. A zero-text item (Alt+M) is dropped from the editor text.
 *
 * @param deps - The queue, the editor, the compositor and the mode manager.
 * @param item - The aborted item.
 * @param rollback - Drops the orphan user turn. Omit it before `agent.run`.
 */
export function abortTurn(deps: AbortDeps, item: ReplQueueItem, rollback?: () => void): void {
  const mode = deps.modeManager?.active()
  const activeModeLabel = mode?.label ?? mode?.id ?? null
  const echo = formatAbortedEcho(deps.displayText(item.text), { activeModeLabel })
  deps.compositor.writeStream(`${echo}\n`)
  rollback?.()
  restoreTyped(deps, isTyped(item) ? [item.text] : [])
}

/** Put `first`, the typed prompts that wait in the queue, and the draft into the editor. */
function restoreTyped(deps: AbortDeps, first: string[]): void {
  const { queue } = deps
  const typed = queue.filter(isTyped)
  if (typed.length > 0) {
    queue.splice(0, queue.length, ...queue.filter((q) => !isTyped(q)))
  }
  deps.persistQueue()
  const texts = [...first, ...typed.map((q) => q.text)]
  const buffer = [formatRestoredMessages(texts), draftOf(deps.editor)]
  deps.editor.setBuffer?.(buffer.filter((t) => t.length > 0).join("\n"))
}

/**
 * One recovery for the same prompt with no progress. A context overflow makes
 * the REPL compact and queue the prompt again (source `recovery`). When that
 * turn overflows too, another one cannot help, and it would go on for ever.
 * Progress (a completed model reply or a tool result) permits a new recovery.
 */
export class RecoveryGuard {
  private progress = false

  /** Watch the events of a new turn for progress, and pass them to `next`. */
  watch<A extends unknown[], R>(
    next: (event: AgentEvent, ...rest: A) => R,
  ): (event: AgentEvent, ...rest: A) => R {
    this.progress = false
    return (event, ...rest) => {
      if (event.type === "turn_completed" || event.type === "tool_result") this.progress = true
      return next(event, ...rest)
    }
  }

  /**
   * Call it when the turn of `item` ended with a context overflow.
   *
   * @returns True when the REPL can recover. On a stop, only typed input
   *   goes back to the editor. The caller reports failed injections.
   */
  canRecover(deps: AbortDeps, item: ReplQueueItem, original: ReplQueueItem): boolean {
    if (item.source !== "recovery" || this.progress) return true
    const restoredRetry =
      original.source === "recovery" && original.injectSource === undefined && !original.schedule
    if (!isTyped(original) && !restoredRetry) return false
    restoreTyped(deps, [original.retryDraft ?? original.text])
    deps.compositor.writeStream(`  ${c.boldYellow("!")} ${c.yellow(CONTEXT_STILL_FULL_TEXT)}\n`)
    return false
  }
}
