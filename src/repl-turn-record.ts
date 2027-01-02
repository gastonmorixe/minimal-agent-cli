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
import { isTypedItem } from "./repl-rewind-hold.ts"
import {
  editorDraft,
  type HistorySettled,
  REWIND_ABORT,
  REWIND_STOP_LIMIT_MS,
  type StoppedBack,
} from "./repl-rewind-stop.ts"
import { CONTEXT_STILL_FULL_TEXT } from "./startup/core-text.ts"
import { c, formatAbortedEcho } from "./ui/style/ansi.ts"

/** The rows of {@link markSavedRows}. */
const savedRows = new WeakSet<ReplQueueItem>()

/**
 * Mark rows from the queue file for draft restoration. Keep their record origin.
 *
 * @param items - The rows.
 */
export function markSavedRows(items: readonly ReplQueueItem[]): void {
  for (const item of items) savedRows.add(item)
}

/** A saved retry owns its turn but can still carry a user draft. */
function isUserRetry(item: ReplQueueItem): boolean {
  return item.source === "recovery" && item.injectSource === undefined && !item.schedule
}

/** Never treat an injected report as typed, even without a source label. */
export function goesToEditor(item: ReplQueueItem): boolean {
  if (!savedRows.has(item)) return isTypedItem(item)
  if (item.source === "inject" || item.schedule) return false
  return isUserRetry(item) || isTypedItem({ ...item, source: undefined })
}

/** A `history-edit` line that changes the chat: a rewind or an undo. */
const GUARDED_LINE = /^(commit|undo)(?:\s|$)/

/** The word that asks for a stop of the running turn before the act. */
const STOP_TURN_WORD = /(?:^|\s)stop-turn(?:\s|$)/

/**
 * What the guard needs to stop a running turn before a rewind or an undo.
 * With no deps the guard stops no turn, as before.
 */
export interface HistoryEditGuardDeps {
  /** Send {@link REWIND_ABORT} on the abort bus. False when no turn took it. */
  requestAbort(): boolean
  /** True from the dequeue of a prompt to the next head of the turn loop. */
  turnOwnsHistory(): boolean
  /** The turn loop resolves it after `turnOwnsHistory = false`. */
  settled: HistorySettled
  /**
   * Gets what goes back to the user when the act of a stopped turn ends. The
   * guard calls it before it wakes the loop. See `putStoppedBack`.
   */
  stoppedBack?(back: StoppedBack): void
}

/**
 * Keep a history cut and a live turn mutually exclusive. The provider calls
 * afterCommit only on success, so the command owns release on every path.
 */
export class HistoryEditGuard {
  private committing = false
  private prepared: { core: AgentCore; messages: Message[] } | null = null
  /** The prompt of the turn that stopped for the act of now. */
  private kept: { text: string | null; inFile: boolean } | null = null
  /** True when the act of now changed the chat. */
  private done = false
  /** True when the turn did not stop before the limit of the act of now. */
  private late = false

  /**
   * Make the guard.
   *
   * @param deps - The turn stop. Omit it for a guard that stops no turn.
   */
  constructor(private readonly deps?: HistoryEditGuardDeps) {}

  /** Block dequeue until the edit queues its replacement or reports failure. */
  active(): boolean {
    return this.committing
  }

  /** Only the matching dispatch may release the guard. */
  async dispatch(text: string, run: () => Promise<void>, wake: () => void): Promise<void> {
    const command = parseCommandLine(text)
    if (command?.name !== "history-edit" || !GUARDED_LINE.test(command.argv)) return run()
    if (this.committing) return
    // The guard is set before the stop, so the loop takes no queued prompt after it.
    this.committing = true
    this.done = false
    this.late = false
    try {
      if (this.deps && STOP_TURN_WORD.test(command.argv)) await this.stopTurn(this.deps)
      await run()
    } finally {
      this.prepared = null
      this.committing = false
      try {
        this.release()
      } catch {
        // A paint fault in the report must not keep the loop asleep.
      }
      wake()
    }
  }

  /**
   * Stop the running turn and wait until the turn loop no longer owns the
   * history. The close of the turn record is too early for that. After the
   * limit the command still runs: the host check refuses it, and nothing is
   * removed. A refused abort means that the turn is ending, so the wait is the
   * same.
   */
  private async stopTurn(deps: HistoryEditGuardDeps): Promise<void> {
    if (!deps.turnOwnsHistory()) return
    const settled = deps.settled.wait(REWIND_STOP_LIMIT_MS)
    deps.requestAbort()
    this.late = !(await settled)
  }

  /**
   * The abort path of a turn with `rewindStop` calls it in place of the move
   * to the editor. The guard keeps the text of the stopped prompt until the
   * act ends. A turn that ends after its act ended (the limit came first)
   * gives its text back at once, as for a failed act, but it holds no row: the
   * hold started at the end of the act.
   *
   * @param item - The stopped queue row.
   * @param inFile - True when `agent.run` started, so the prompt is in the session file.
   */
  stopped(item: ReplQueueItem, inFile: boolean): void {
    const draft = item.retryDraft ?? item.text
    const text = goesToEditor(item) && draft.trim().length > 0 ? draft : null
    if (this.committing) this.kept = { text, inFile }
    else this.deps?.stoppedBack?.({ text, failed: true, only: "mark" })
  }

  /** The rewind host calls it after the write: the act of now changed the chat. */
  actDone(): void {
    if (this.committing) this.done = true
  }

  /** Report the stopped prompt at the end of the act. The text never goes to a later act. */
  private release(): void {
    const { kept, done, late } = this
    this.kept = null
    this.done = false
    if (!kept) {
      if (late && !done) this.deps?.stoppedBack?.({ text: null, failed: true, only: "hold" })
      return
    }
    // The text goes back when the act failed, or when the prompt is in no file.
    const back = !done || !kept.inFile
    this.deps?.stoppedBack?.({ text: back ? kept.text : null, failed: !done })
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
    this.done = true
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
  /** True when that abort was the stop for a rewind or an undo ({@link REWIND_ABORT}). */
  rewindStop: boolean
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
        rewindStop: false,
      }
      const onAbort = (reason: AbortReason): void => {
        if (open !== turn) return
        turn.aborted = true
        turn.modeInterrupt = reason.kind === "programmatic" && reason.tag === "mode-interrupt"
        turn.rewindStop = reason.kind === "programmatic" && reason.tag === REWIND_ABORT.tag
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

/** Restore only the failed submission. Other queued prompts still have their own turns. */
export function restoreFailedPrompt(editor: AbortDeps["editor"], item: ReplQueueItem): void {
  if (!isTypedItem(item) || !item.text) return
  editor.setBuffer?.([item.text, editorDraft(editor)].filter(Boolean).join("\n"))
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

/** The options of {@link abortTurn}. */
export interface AbortTurnOptions {
  /** True for the stop before a rewind or an undo: nothing moves to the editor. */
  keepQueue?: boolean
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
 * With `keepQueue` (the stop for a rewind or an undo) nothing moves: no typed
 * row and no stopped prompt goes to the editor, and the queue does not change.
 * The echo and the rollback stay. The caller then gives the item to
 * {@link HistoryEditGuard.stopped}, which keeps its text until the act ends.
 *
 * @param deps - The queue, the editor, the compositor and the mode manager.
 * @param item - The aborted item.
 * @param rollback - Drops the orphan user turn. Omit it before `agent.run`.
 * @param opts - The options. Pass `keepQueue` for a turn whose record has `rewindStop`.
 */
export function abortTurn(
  deps: AbortDeps,
  item: ReplQueueItem,
  rollback?: () => void,
  opts?: AbortTurnOptions,
): void {
  const mode = deps.modeManager?.active()
  const activeModeLabel = mode?.label ?? mode?.id ?? null
  const echo = formatAbortedEcho(deps.displayText(item.text), { activeModeLabel })
  deps.compositor.writeStream(`${echo}\n`)
  rollback?.()
  if (opts?.keepQueue === true) return
  restoreTyped(deps, goesToEditor(item) ? [item.retryDraft ?? item.text] : [])
}

/** Put `first`, the typed prompts that wait in the queue, and the draft into the editor. */
function restoreTyped(deps: AbortDeps, first: string[]): void {
  const { queue } = deps
  const typed = queue.filter(goesToEditor)
  if (typed.length > 0) {
    queue.splice(0, queue.length, ...queue.filter((q) => !goesToEditor(q)))
  }
  deps.persistQueue()
  const texts = [...first, ...typed.map((q) => q.retryDraft ?? q.text)]
  const buffer = [formatRestoredMessages(texts), editorDraft(deps.editor)]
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
    // A restart does not give a queued retry another automatic compaction.
    if (item.source !== "recovery" || this.progress) return true
    if (!isTypedItem(original) && !isUserRetry(original)) return false
    restoreTyped(deps, [original.retryDraft ?? original.text])
    deps.compositor.writeStream(`  ${c.boldYellow("!")} ${c.yellow(CONTEXT_STILL_FULL_TEXT)}\n`)
    return false
  }
}
