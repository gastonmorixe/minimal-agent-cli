/**
 * The rewind parts of one live REPL, joined: the hold of the typed queue rows,
 * the gate of a stale session, the turn stop, the rewind host, the key facts of
 * the editor and the `Esc` hint. Kept out of `repl-live-area.ts` for its
 * `max-lines` budget: the live area has one short call for each step.
 *
 * With the rewind switch off, no host is installed, no row is held, the store
 * is never asked if it is stale, and the mid-turn drain takes what it took
 * before.
 *
 * @module repl-rewind-wiring
 */

import type { SidebandReader } from "@minimal-agent/core/host/sideband"
import type { UserRecordOrigin } from "@minimal-agent/core/host-kit/session-store"
import type { PromptSource } from "@minimal-agent/core/plugin-api/types/plugin"
import type { AbortBus } from "./bus/abort-bus.ts"
import type { EnqueuePrompt, InjectMeta } from "./commands/dispatch-submit.ts"
import type { ReplAgentLike, ReplEditor } from "./repl.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import type { EditorHooksLoader } from "./repl-editor-hooks.ts"
import { originOfItem, originOfItems } from "./repl-origin.ts"
import { createRewindHost, keepNotes, type RewindHost } from "./repl-rewind.ts"
import { rewindUxWish } from "./repl-rewind-flag.ts"
import {
  createQueueHold,
  createStaleGate,
  isTypedItem,
  type QueueHold,
  staleBandText,
} from "./repl-rewind-hold.ts"
import {
  createHistorySettled,
  editorDraft,
  putStoppedBack,
  REWIND_ABORT,
} from "./repl-rewind-stop.ts"
import {
  type AbortDeps,
  abortTurn,
  HistoryEditGuard,
  type HistoryEditGuardDeps,
  markSavedRows,
  type TurnRecord,
} from "./repl-turn-record.ts"
import { setFooterTail } from "./terminal-kit/footer-tail.ts"
import type { RewindMarkerData } from "./ui/rewind-panel-types.ts"
import { createEscHint } from "./ui/status/esc-hint.ts"
import { c } from "./ui/style/ansi.ts"

/** The time of the `Esc` hint: the same as the wait for the second `Esc`. */
const ESC_HINT_MS = 500

/** The paint after the hint ends comes a moment later, so the block is surely over. */
const ESC_HINT_SLACK_MS = 10

/** The key of the hint in the last block of the status bar. */
const ESC_HINT_KEY = "host:esc-hint"

/** The editor methods that the wiring uses. */
type WiringEditor = Pick<
  ReplEditor,
  | "setBuffer"
  | "buffer"
  | "setKeyFacts"
  | "onEscPending"
  | "prependToSavedDraft"
  | "overlayTakesEsc"
  | "overlayHidesPrompt"
>

/** The loader methods that the wiring uses. */
type WiringLoader = EditorHooksLoader & {
  setRewindHandler?(handler: RewindHost): void
  sideband?(): Pick<SidebandReader, "find">
}

/** Collaborators from the live-area closure. */
export interface RewindWiringDeps {
  agent: Pick<ReplAgentLike, "agentCore" | "notePreviousTurnAborted" | "isSessionStale">
  loader: WiringLoader | null
  editor: WiringEditor
  abortBus: Pick<AbortBus, "requestAbort">
  queue: ReplQueueItem[]
  sessionId: string | undefined
  /** True from the dequeue of a prompt to the next head of the turn loop. */
  turnOwnsHistory(): boolean
  compacting(): boolean
  columns(): number | undefined
  persistQueue(): void
  renderDecoration(): void
  writeNoticeLines(lines: string[]): void
  wakeWaiter(): void
  /** Close the queue navigation overlay. */
  closeQueueNav(): void
  /** Paint the status bar again with the last values of its blocks. */
  repaintFooter(): void
  /** The environment with the rewind switch. The default is `process.env`. */
  env?: Record<string, string | undefined>
}

/** How a turn ended that did not complete. */
export interface StoppedTurn {
  turn: TurnRecord
  item: ReplQueueItem
  /** Drops the orphan user turn. Absent when `agent.run` did not start. */
  rollback?: () => void
  /** True when the turn stopped because another process replaced the session file. */
  stale?: boolean
}

/** The hooks of the live area. Each one is for one place in `repl-live-area.ts`. */
export interface RewindWiring {
  readonly historyEdit: HistoryEditGuard
  readonly hold: QueueHold
  /** Gets the marker of each panel view, and null at the close. */
  onMarker(data: RewindMarkerData | null): void
  /** The loop head, after `turnOwnsHistory = false`. The row to run, or -1 to wait. */
  nextIndex(): number
  /** The count of rows that a mid-turn drain takes now, `n` maximum. */
  takeable(n: number): number
  /** Keep the origin of a drained group for {@link lastOrigin}. */
  drained(items: readonly ReplQueueItem[]): void
  /** The origin of the last drained text. Undefined when the rows had 2 origins. */
  lastOrigin(): UserRecordOrigin | undefined
  /** The queue position of a new prompt. A prompt of the user ends the hold and goes first. */
  admitAt(source: PromptSource, inject: InjectMeta | undefined, at?: number): number | undefined
  /** Run `submit` as a line that the user sent now. */
  userLine<T>(submit: () => T): T
  /** Dispatch a command line through the history guard. */
  dispatch(
    text: string,
    enqueue: EnqueuePrompt | undefined,
    apply: (enqueue: EnqueuePrompt | undefined) => Promise<void>,
  ): Promise<void>
  /** Refuse a prompt of the user in a stale session. True: the text is in the editor again. */
  refuseSend(text: string): boolean
  /** The first line of the queue band, or null. */
  band(columns: number): string | null
  /** True when `err` says that another process replaced the session file. */
  isStaleError(err: unknown): boolean
  /**
   * Call it before the rollback or the recovery of a failed turn, and call the
   * result after it: a rewind note that the model did not answer stays.
   */
  keepNotes(): () => void
  /** Prepend restored prompts to the saved draft or the current editor draft. */
  putBack(text: string): void
  /** Finish a stopped turn: the echo, the rollback, and where its prompt goes. */
  finishStopped(deps: AbortDeps, stopped: StoppedTurn): void
  dispose(): void
}

/**
 * Join the rewind parts for one live REPL. Call it after the queue file is
 * loaded, and before the turn loop starts.
 *
 * @param deps - The live-area collaborators. Each function is called late.
 * @returns The hooks of the live area.
 */
export function createRewindWiring(deps: RewindWiringDeps): RewindWiring {
  const { agent, loader, editor, queue } = deps
  const on = rewindUxWish(deps.env)
  const hold = createQueueHold()
  const settled = createHistorySettled()
  const stale = createStaleGate(() => on && agent.isSessionStale?.() === true)
  const escHint = createEscHint(Date.now)
  let origin: UserRecordOrigin | undefined
  let userSends = false
  let hintTimer: ReturnType<typeof setTimeout> | null = null
  /** A text that came back while a modal hid the prompt. The close of the modal clears the buffer. */
  let parked: string | null = null

  // The queue file can hold marks of a run with the switch on.
  if (!on) hold.end(queue)
  // The text of a saved retry is only in its row, so a stop or a second overflow
  // must give it back. With the switch off, each saved row counts as typed, as
  // before the file kept the source.
  markSavedRows(queue.filter((item) => !item.schedule && (!on || item.source === "recovery")))

  const setDraft = (text: string): void => {
    if (editor.overlayHidesPrompt?.() === true) parked = parked ? `${parked}\n${text}` : text
    else editor.setBuffer?.(text)
  }
  const putBack = (text: string): void => {
    if (editor.prependToSavedDraft?.(text) === true) return
    setDraft([text, editorDraft(editor)].filter((t) => t.length > 0).join("\n"))
  }
  const unpark = (): void => {
    if (parked === null || editor.overlayHidesPrompt?.() === true) return
    const text = parked
    parked = null
    putBack(text)
  }

  const guardDeps: HistoryEditGuardDeps = {
    requestAbort: () => deps.abortBus.requestAbort(REWIND_ABORT),
    turnOwnsHistory: deps.turnOwnsHistory,
    settled,
    stoppedBack: (back) =>
      putStoppedBack(
        {
          queue,
          hold,
          editor: {
            prependToSavedDraft: (text) => editor.prependToSavedDraft?.(text) === true,
            setBuffer: setDraft,
            buffer: () => editor.buffer?.(),
          },
          noteAborted: () => agent.notePreviousTurnAborted?.(),
          persistQueue: deps.persistQueue,
          renderDecoration: deps.renderDecoration,
        },
        back,
      ),
  }
  // With the switch off, the guard stops no turn and holds no row.
  const historyEdit = new HistoryEditGuard(on ? guardDeps : undefined)

  const host = createRewindHost({
    queue,
    persistQueue: deps.persistQueue,
    renderDecoration: deps.renderDecoration,
    columns: deps.columns,
    writeBlock: deps.writeNoticeLines,
    core: () => (deps.sessionId ? agent.agentCore?.() : undefined),
    busy: () => (deps.compacting() ? "compacting" : deps.turnOwnsHistory() ? "turn" : null),
    hold,
  })
  if (on) {
    loader?.setRewindHandler?.({
      beforeWrite: (p) => host.beforeWrite(p),
      afterWrite: (done) => {
        // First: else the guard reports a failed act and puts the stopped prompt back.
        historyEdit.actDone()
        deps.closeQueueNav()
        return host.afterWrite(done)
      },
      setMarker: (data) => host.setMarker(data),
    })
  }

  const keep = (): (() => void) => {
    const core = on ? agent.agentCore?.() : undefined
    return core ? keepNotes(core, loader?.sideband?.()) : () => {}
  }

  const paintHint = (): void => {
    const text = escHint.block()
    setFooterTail(ESC_HINT_KEY, text === null ? "" : c.dim(text))
    deps.repaintFooter()
  }
  const showHint = (text: string, ms: number): void => {
    if (hintTimer !== null) clearTimeout(hintTimer)
    hintTimer = ms > 0 ? setTimeout(paintHint, ms + ESC_HINT_SLACK_MS) : null
    escHint.show(text, ms)
    paintHint()
  }

  editor.setKeyFacts?.(() => ({
    turnRunning: deps.turnOwnsHistory(),
    compacting: deps.compacting(),
    queued: queue.length,
  }))
  editor.onEscPending?.((text) => showHint(text, ESC_HINT_MS))
  // Both run after the host listeners of `repl-editor-hooks.ts` (priority 5000).
  const late = (channel: string, listener: () => void): unknown =>
    loader
      ?.hooks()
      .on(channel, listener, { caller: "agent", priority: 4000, label: `agent:${channel}:rewind` })
  late("editor.overlay.open", () => {
    if (hintTimer !== null) showHint("", 0)
  })
  late("editor.overlay.close", unpark)

  const tellStale = (): void => {
    const notice = stale.notice()
    if (notice !== null) deps.writeNoticeLines([notice])
    deps.renderDecoration()
  }

  const admitAt: RewindWiring["admitAt"] = (source, inject, at) => {
    if (source !== "user" || inject) return at
    return releaseHold() ? 0 : at
  }
  /** End the hold. True when a row was held: then the new prompt goes first. */
  function releaseHold(): boolean {
    const held = queue.some((item) => item.held === true)
    hold.end(queue)
    return held
  }

  return {
    historyEdit,
    hold,
    onMarker: (data) => host.setMarker(data),
    nextIndex() {
      settled.resolve()
      if (queue.length === 0) return -1
      if (stale.blocked()) {
        tellStale()
        return -1
      }
      const next = hold.nextIndex(queue)
      // Only held rows: show their band, also after a restart with a saved hold.
      if (next < 0) deps.renderDecoration()
      return next
    },
    takeable(n) {
      // With the switch off, the drain takes each row that it took before.
      if (!on) return n
      return stale.blocked() ? 0 : hold.takeable(queue, n)
    },
    drained(items) {
      const first = originOfItems(items)
      const same = items.every((item) => originOfItem(item).source === first.source)
      // `takeable` gave one group, so the first row decides. A mixed text of the
      // old drain gets no origin: unknown is better than wrong.
      origin = on || same ? first : undefined
    },
    lastOrigin: () => origin,
    admitAt,
    userLine(submit) {
      userSends = true
      try {
        return submit()
      } finally {
        userSends = false
      }
    },
    dispatch(text, enqueue, apply) {
      // `submitSlash` calls this in the same tick, so the flag is of this line.
      const sent = userSends
      const admit: EnqueuePrompt | undefined =
        sent && enqueue
          ? (prompt, lines, submittedAt, source, inject, at) =>
              enqueue(prompt, lines, submittedAt, source, inject, releaseHold() ? 0 : at)
          : enqueue
      return historyEdit.dispatch(text, () => apply(admit), deps.wakeWaiter)
    },
    refuseSend(text) {
      if (!stale.blocked()) return false
      putBack(text)
      tellStale()
      return true
    },
    band(columns) {
      if (queue.length > 0 && stale.blocked()) return staleBandText(queue.length)
      return hold.bandText(queue, columns)
    },
    isStaleError: (err) => on && stale.isStaleError(err),
    keepNotes: keep,
    putBack,
    finishStopped(abort, { turn, item, rollback: undo, stale: staleStop }) {
      const rollback =
        undo &&
        (() => {
          const restore = keep()
          undo()
          restore()
        })
      if (turn.rewindStop) {
        abortTurn(abort, item, rollback, { keepQueue: true })
        historyEdit.stopped(item, rollback !== undefined)
        return
      }
      if (staleStop) {
        // The queue rows keep their places. Only the prompt of this turn goes back.
        abortTurn(abort, item, rollback, { keepQueue: true })
        if (!isTypedItem(item)) queue.unshift(item)
        else if (item.text.trim()) putBack(item.text)
        deps.persistQueue()
        tellStale()
        return
      }
      // An open panel holds the draft, and its close replaces the buffer. So the
      // texts go before the saved draft, and the staged text is not a draft.
      const panelOpen =
        editor.overlayTakesEsc?.() === true && editor.overlayHidesPrompt?.() !== true
      if (!panelOpen) return abortTurn(abort, item, rollback)
      const setBuffer = (text: string): void => {
        if (text && editor.prependToSavedDraft?.(text) !== true) editor.setBuffer?.(text)
      }
      abortTurn({ ...abort, editor: { setBuffer } }, item, rollback)
    },
    dispose() {
      if (hintTimer !== null) clearTimeout(hintTimer)
      hintTimer = null
      setFooterTail(ESC_HINT_KEY, "")
    },
  }
}
