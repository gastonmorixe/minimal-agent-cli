/**
 * Persistent multiline editor driven by raw stdin and rendered through a
 * {@link Compositor}'s live area.
 *
 * Unlike {@link RawInput}, which mounts and unmounts on every read, an
 * `EditorController` is started once and stays alive for the entire REPL
 * session. Submits emit events; the buffer is cleared in place; raw mode
 * and bracketed paste stay enabled the whole time. This is what keeps the
 * "❯ " prompt visible while the agent is working.
 *
 * @module editor-controller
 */

import { EventEmitter } from "node:events"
import type { Hooks } from "@minimal-agent/core/host-kit/hooks"
import { truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { type AbortBus, abortBus } from "./bus/abort-bus.ts"
import {
  EscapeHatch,
  type FsmEffect,
  type FsmOptions,
  type FsmState,
  step as fsmStep,
  initialState as initialFsmState,
  type QuitReason,
} from "./bus/abort-quit-fsm.ts"
import { isExitCommand } from "./commands/exit.ts"
import { BufferStyleLayers } from "./editor/buffer-style-layers.ts"
import { fitWindow, scrollIndicator } from "./editor/editor-window.ts"
import { FooterLayers } from "./editor/footer-layers.ts"
import { EditorKeyDispatcher, type KeyDispatchHost } from "./editor/key-dispatch.ts"
import { LiveBatch, statusBand, statusRowsEqual } from "./editor/live-batch.ts"
import { editorLayout } from "./editor/live-layout.ts"
import {
  fillBuffer,
  type KeyFacts,
  type OverlayCloseOpts,
  type OverlayOpts,
  PanelMode,
} from "./editor/panel-mode.ts"
import { exitOnSignal } from "./editor/signal-exit.ts"
import {
  BUFFER_STYLE_SOURCE_DEFAULT,
  type BufferStyleSourceId,
  type BufferStyleSpan,
  type CompositorLike,
  type EditorControllerOptions,
  type EditorKeyPayload,
  type EditorKeyResult,
  FOOTER_LAYER_ARMED,
  FOOTER_LAYER_DEFAULT,
  FOOTER_LAYER_OVERLAY,
  FOOTER_PRIORITY_ARMED,
  FOOTER_PRIORITY_OVERLAY,
  type FooterLayer,
  type FooterLayerId,
  KITTY_KEYBOARD_DISABLE,
  KITTY_KEYBOARD_ENABLE,
  type QueueKeyContext,
  type QueueKeyHandler,
  type QueueKeyResult,
  type SetFooterLayerOptions,
  XTERM_FORMAT_OTHER_KEYS_DISABLE,
  XTERM_FORMAT_OTHER_KEYS_ENABLE,
  XTERM_MODIFY_OTHER_KEYS_DISABLE,
  XTERM_MODIFY_OTHER_KEYS_ENABLE,
} from "./editor/types.ts"
import { VerticalNavigator } from "./editor/vertical-nav.ts"
import { EditorBuffer } from "./input/editor-buffer.ts"
import { type InputCaptureStack, inputCaptureStack } from "./input/input-capture-stack.ts"
import { asyncImageHook, interceptorHook, PasteHookRegistry } from "./paste/paste-hooks.ts"
import { formatArmedFooter } from "./ui/chrome/armed-footer.ts"
import { computeCursorVisualPos, EditorRenderer } from "./ui/editor/renderer.ts"
import { liveAreaRowBudget } from "./ui/live-area-fit.ts"
import type { PickerView } from "./ui/picker-view.ts"
import type { RewindPanelView } from "./ui/rewind-panel-types.ts"

// Public surface lives in `src/editor/types.ts` and is re-exported here
// so external consumers (commands, tests, plugins) keep their existing
// `import { ... } from "./editor-controller.ts"` paths.
export type {
  BufferStyleSourceId,
  BufferStyleSpan,
  CompositorLike,
  EditorControllerOptions,
  EditorKeyPayload,
  EditorKeyResult,
  FooterLayer,
  FooterLayerId,
  QueueKeyContext,
  QueueKeyHandler,
  QueueKeyResult,
  SetFooterLayerOptions,
}
export {
  BUFFER_STYLE_SOURCE_DEFAULT,
  FOOTER_LAYER_ARMED,
  FOOTER_LAYER_DEFAULT,
  FOOTER_LAYER_OVERLAY,
  FOOTER_PRIORITY_ARMED,
  FOOTER_PRIORITY_OVERLAY,
}

/**
 * Active controllers with raw mode currently engaged. Process-level cleanup
 * hooks below restore terminal state if we're killed by a signal.
 */
const activeControllers = new Set<EditorController>()

let cleanupHooksInstalled = false
function installCleanupHooksOnce(): void {
  if (cleanupHooksInstalled) return
  cleanupHooksInstalled = true
  const restoreAll = () => {
    for (const c of activeControllers) {
      try {
        c.emergencyRestore()
      } catch {
        // best-effort
      }
    }
  }
  process.on("exit", restoreAll)
  // SIGTERM and SIGHUP wait for a running compact. SIGINT (the user) does not.
  const io = { restore: restoreAll, exit: (code: number) => process.exit(code) }
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => void exitOnSignal(sig, io))
  }
}

/**
 * Orchestrates the interactive prompt: owns the editor buffer, key dispatch
 * (including the plugin `editor.key` hook chain), kill-ring, history
 * navigation, and submit/cancel events for the REPL.
 */
export class EditorController extends EventEmitter {
  private readonly buf = new EditorBuffer()
  private readonly renderer: EditorRenderer
  private readonly compositor: CompositorLike
  private readonly stdin: NodeJS.ReadStream
  private readonly output: Pick<NodeJS.WriteStream, "write"> & { columns?: number; rows?: number }
  private suppressCompletions = false

  /** Mark the active prompt's hook events so completions leave its draft alone. */
  setCompletionSuppressed(suppressed: boolean): void {
    this.suppressCompletions = suppressed
  }

  /** Update the current picker's model without taking ownership of the prompt. */
  setPickerView(view: PickerView | null): void {
    this.footerLayers.setPicker(view)
  }
  private readonly maxLiveHeight: () => number
  private viewportTop = 0
  /**
   * Byte-stream key dispatcher: owns the `pending` buffer, the
   * bracketed-paste flag, and the bare-Esc disambiguation timer, and
   * routes parsed keys back into this controller through the
   * {@link KeyDispatchHost} closure bag built in the constructor.
   */
  private readonly dispatcher: EditorKeyDispatcher
  /**
   * Coalescing window (ms) for resize-driven repaints; see
   * {@link EditorControllerOptions.resizeDebounceMs}. 0 = synchronous.
   */
  private readonly resizeDebounceMs: number
  /** Trailing-edge timer that fires the single coalesced resize repaint. */
  private resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * The paste hook chain (`paste/paste-hooks.ts`). The dispatcher runs it ONE
   * time for each paste (bracketed or Ctrl+V), with the whole text. A host
   * passes the process chain in `opts.pasteHooks`; else the editor has its own.
   */
  readonly pasteHooks: PasteHookRegistry
  /**
   * Optional Ctrl+V handler. Returns the clipboard text, or `null` for
   * "nothing to paste". Wired by the host via {@link setClipboardPasteHandler}.
   * The returned text runs through the paste chain, so a returned drop-path
   * still gets the media treatment. Must not throw : a throw is caught and the
   * keystroke becomes a no-op (no literal `\x16` inserted).
   */
  private clipboardPaste?: () => string | null
  private started = false
  /** Holds the live-area repaints of one frame (see {@link batch}). */
  private readonly liveBatch = new LiveBatch(() => this.repaint())
  private cycleForward: (() => void) | null = null
  private cycleBackward: (() => void) | null = null
  /**
   * Alt+M interrupt-and-apply-mode handler. Wired by the REPL.
   *
   * Fires only when the host opts in by calling
   * {@link setModeInterruptHandler}. The keypress is otherwise dropped
   * (no literal `m` inserted, no surprises) : the wiring is per-host,
   * not always-on.
   */
  private modeInterrupt: (() => void) | null = null
  /** Clear-mode handler (Backspace/Delete on an empty buffer). Wired by the REPL. */
  private modeClear: (() => void) | null = null
  /**
   * Submit-queue navigation hook. Wired by the REPL via
   * {@link setQueueKeyHandler}. Consulted BEFORE default handling for
   * ArrowUp / ArrowDown / Enter / Escape / printable keys so the host
   * can run the dequeue / remove / dequeue-all overlay. Null (the
   * default, and in tests / no-queue runs) means "no queue nav" and the
   * editor behaves exactly as before. See {@link tryQueueNav}.
   */
  private queueKeyHandler: QueueKeyHandler | null = null
  /**
   * Optional builder that returns the prompt prefix to bake into
   * {@link submit}'s `commitLines` AT submit-time. When set, replaces
   * the renderer's cached `this.prompt` for the commit-render call
   * (the live prompt continues to use the cached value).
   *
   * Why: a mode toggle can race with Enter (Shift+Tab arrives, the
   * subscriber repaints, BUT a stale repaint via resize / debounce
   * could leave the cached prefix one tick behind). The mode-change
   * attachment that ships with the turn always reflects the active
   * mode at consume-time, so the scrollback prefix should match. The
   * cleanest fix is to query the freshest prefix at commit-time.
   *
   * Pass `null` to detach. When unset, the cached
   * `this.renderer.prompt` is used (current behavior, byte-stable).
   */
  private commitPromptBuilder: (() => string) | null = null
  /**
   * Wrap-aware vertical cursor movement with sticky visual column.
   * Owns the sticky-column state; see `editor/vertical-nav.ts`.
   */
  private readonly verticalNav: VerticalNavigator
  private readonly abortBus: AbortBus
  /**
   * Optional hooks facade. Non-null when constructed with `hooks` opt.
   * Only consulted before applying intercept-eligible keys (currently
   * ArrowUp, ArrowDown, Ctrl+R). Null means "skip the emit, run default".
   */
  private readonly hooks: Hooks | null
  /**
   * LIFO transient capture stack consulted BEFORE {@link hooks} on the
   * ESC dispatch path. See {@link InputCaptureStack} for the design;
   * the dispatch order lives in `editor/key-dispatch.ts`.
   */
  private readonly inputCaptureStack: InputCaptureStack
  // ── abort/quit FSM ──────────────────────────────────────────────────────
  //
  // Owns the Ctrl+C / Esc → abort / quit-confirm state machine. Kept inside
  // the editor (rather than the REPL) because every input byte for the
  // FSM passes through here AND so does the footer rendering, so the two
  // halves don't need to round-trip events.
  //
  // See {@link applyEffects} for the effect → IO mapping. The host
  // subscribes to the `"quit"` event (replaces the old `"cancel"` event).
  private fsmState: FsmState = initialFsmState()
  private readonly fsmOptions: FsmOptions
  private readonly nowFn: () => number
  private readonly exitFn: (code: number) => void
  private readonly escapeHatch = new EscapeHatch()
  private readonly armedTickMs: number
  private armedTicker: ReturnType<typeof setInterval> | null = null
  private armedExpireTimer: ReturnType<typeof setTimeout> | null = null
  /** Cached armed-source so re-paints (every 250ms) reuse it. */
  private armedSource: "idle-confirm" | "post-abort" | null = null
  /** Cached armed expiresAt so the tick painter can format the countdown. */
  private armedExpiresAt = 0
  // ── input-event broadcasting ────────────────────────────────────────────
  // Coalesced "buffer text changed" notification. Listeners (e.g. the
  // auto-ASK heuristic) subscribe via `editor.on("input", ...)`. Fires
  // only when the buffer's text differs from the last emitted snapshot
  // (cursor-only moves do NOT fire), with a `inputDebounceMs` debounce
  // so a fast typist gets one event per pause, not one per keystroke.
  // Producer-side debouncing keeps the keystroke path free of listener
  // work - the timer callback is the only thing that runs on the event
  // loop after typing stops, and listeners run inside that callback (so
  // a slow listener delays only the NEXT debounce window, not the next
  // keystroke).
  private inputDebounce: ReturnType<typeof setTimeout> | null = null
  private lastEmittedInputText: string | null = null
  /**
   * Last buffer text we broadcast on `editor.buffer.changed`. Separate
   * from {@link lastEmittedInputText} because the `"input"` EventEmitter
   * channel is debounced (~120 ms by default) and the
   * `editor.buffer.changed` plugin channel is not — overlays like the
   * slash menu need per-edit precision.
   */
  // The initial blank prompt is not an edit. A deferred empty event can
  // otherwise close a completion opened by the first key.
  private lastEmittedBufferText = ""
  private inputSeq = 0
  private readonly inputDebounceMs: number
  private onDataBound = (chunk: string | Buffer): void => {
    this.panel.keyPressed()
    this.dispatcher.onData(chunk)
  }

  constructor(opts: EditorControllerOptions) {
    super()
    this.renderer = new EditorRenderer({
      prompt: opts.prompt,
      continuationPrompt: opts.continuationPrompt,
      showHidden: opts.showHidden ?? false,
    })
    this.compositor = opts.compositor
    this.stdin = opts.stdin ?? process.stdin
    this.output = opts.output ?? process.stdout
    const cap = opts.maxLiveHeight ?? Number.POSITIVE_INFINITY
    this.maxLiveHeight = typeof cap === "function" ? cap : () => cap
    this.inputDebounceMs = opts.inputDebounceMs ?? 120
    this.resizeDebounceMs = opts.resizeDebounceMs ?? 150
    this.abortBus = opts.abortBus ?? abortBus
    this.fsmOptions = opts.quitFsm ?? {}
    this.nowFn = opts.nowFn ?? (() => Date.now())
    this.exitFn = opts.exitFn ?? ((code) => process.exit(code))
    this.armedTickMs = opts.armedTickMs ?? 250
    this.hooks = opts.hooks ?? null
    this.inputCaptureStack = opts.inputCaptureStack ?? inputCaptureStack
    this.verticalNav = new VerticalNavigator(
      this.buf,
      (row) => this.renderer.promptDisplayWidthForRow(row),
      () => (this.output as { columns?: number }).columns,
      (row) => this.renderer.layoutSpans(this.buf, row),
    )
    this.pasteHooks = opts.pasteHooks ?? new PasteHookRegistry()
    this.panel = new PanelMode(this.buf, (on) => this.setCompletionSuppressed(on), opts.spanSource)
    if (opts.spanSource) this.buf.setSpanSource(opts.spanSource)
    this.dispatcher = new EditorKeyDispatcher(this.makeDispatchHost(), {
      bareEscapeMs: opts.bareEscapeMs ?? 20,
      doubleEscapeMs: opts.doubleEscapeMs ?? 500,
      ...(opts.pasteIdleMs !== undefined ? { pasteIdleMs: opts.pasteIdleMs } : {}),
      ...(opts.setTimeout ? { setTimeout: opts.setTimeout } : {}),
      ...(opts.clearTimeout ? { clearTimeout: opts.clearTimeout } : {}),
    })
  }

  /**
   * Build the {@link KeyDispatchHost} closure bag the byte-stream
   * dispatcher drives. Every member forwards to controller state /
   * behavior that the pre-extraction `consumePending` pipeline reached
   * via `this`; the indirection exists purely so the dispatch state
   * machine can live in `editor/key-dispatch.ts`.
   */
  private makeDispatchHost(): KeyDispatchHost {
    return {
      buf: this.buf,
      escapeHatch: this.escapeHatch,
      captureStack: this.inputCaptureStack,
      fsmKind: () => this.fsmState.kind,
      feedFsm: (input) => this.feedFsm(input),
      now: () => this.nowFn(),
      forceQuitEscapeHatch: () => this.applyEffects([{ kind: "quit", reason: "escape-hatch" }]),
      dispatchKeyHook: (key, extra) => this.dispatchKeyHook(key, extra),
      tryQueueNav: (key) => this.tryQueueNav(key),
      isOverlayOwned: () => this.overlayOwner !== null,
      panelKeys: () => this.panel.keys,
      escapePending: () => this.panel.escPending(),
      cycleForward: () => this.cycleForward?.(),
      cycleBackward: () => this.cycleBackward?.(),
      modeInterrupt: () => this.modeInterrupt?.(),
      // Check again: an editor.key listener can open an overlay in dispatch.
      modeClear: () => {
        if (!this.overlayTakesEsc()) this.modeClear?.()
      },
      clipboardPasteText: () => {
        if (!this.clipboardPaste) return null
        try {
          return this.clipboardPaste()
        } catch {
          return null
        }
      },
      pasteHooks: () => this.pasteHooks,
      // No repaint here: the dispatcher's coalesced paste paint shows it.
      setPasteStatus: (line) => this.footerLayers.setQuiet("paste-status", line ? [line] : [], 40),
      moveUpVisual: () => this.verticalNav.moveUp(),
      moveDownVisual: () => this.verticalNav.moveDown(),
      toggleShowHidden: () => this.setShowHidden(!this.renderer.showsHidden),
      submit: () => this.submit(),
      repaint: () => this.repaint(),
      isStarted: () => this.started,
    }
  }

  private navigatedDraft?: string

  /**
   * Build the `editor.key` payload, fire the broadcast-sync emit, and
   * apply any state mutations listeners wrote into `result`. Returns
   * `true` if a listener set `result.halt` (caller skips default
   * handling); `false` if pass-through (caller runs default).
   *
   * Cheap when no listeners are registered — `Hooks.emitSync` short-
   * circuits on a Map lookup + empty-array check (~ microseconds). Safe
   * to call from the keystroke pump on every eligible key.
   *
   * @param key - Canonical key name ("ArrowUp", "ArrowDown", "Ctrl+R", …).
   * @param extra - The pasted text of the key "Paste".
   * @internal
   */
  private dispatchKeyHook(key: string, extra?: Pick<EditorKeyPayload, "text">): boolean {
    if (key === "Enter") {
      const pending = this.resizeDebounceTimer !== null
      const modal = this.overlayTakesEsc()
      if (this.footerLayers.blocksEnter(this.output, this.overlayHidesPrompt(), pending))
        return true
      if (this.panel.blocksEnter(this.output, pending)) return true
      // The slash menu turns Enter into a plugin event. Confirm only here, before that event.
      // Picker paints are async. Ignore stale rows unless the user navigated this exact draft.
      const text = this.buf.toString()
      const selected = this.navigatedDraft === text ? this.footerLayers.selectedId : undefined
      if (!modal && !this.suppressCompletions && isExitCommand(text, selected)) {
        this.buf.clear()
        this.applyEffects([{ kind: "abort-turn" }])
        this.finishQuit("confirmed")
        return true
      }
    }
    if (!this.hooks) return false
    const cols = this.output.columns
    const line = this.buf.lines[this.buf.row] ?? ""
    const promptW = this.renderer.promptDisplayWidthForRow(this.buf.row)
    let visualRow = 0
    let rowsInLogicalLine = 1
    if (cols && cols > 0) {
      const spans = this.renderer.layoutSpans(this.buf, this.buf.row)
      const cur = computeCursorVisualPos(line, this.buf.col, promptW, cols, spans)
      visualRow = cur.visualRow
      rowsInLogicalLine = cur.rowsInLine
    }
    const payload: EditorKeyPayload = {
      key,
      ...(this.suppressCompletions && { suppressCompletions: true as const }),
      buffer: this.buf.toString(),
      cursor: {
        row: this.buf.row,
        col: this.buf.col,
        visualRow,
        rowsInLogicalLine,
        totalLines: this.buf.lines.length,
      },
      ...this.panel.keyFacts(this.output),
      ...(extra?.text !== undefined && { text: extra.text }),
      result: {},
    }
    try {
      this.hooks.emitSync("editor.key", payload)
    } catch (e) {
      // emitSync absorbs listener errors itself; an exception here means
      // the bus itself threw (e.g. shape mismatch). Best-effort log
      // and fall through to default handling.
      process.stderr.write(
        `[editor-controller] editor.key emit threw: ${e instanceof Error ? e.message : String(e)}\n`,
      )
      return false
    }
    if (payload.result.halt && (key === "ArrowDown" || key === "ArrowUp")) {
      this.navigatedDraft = payload.buffer
    }
    if (payload.result.buffer !== undefined) {
      this.setBuffer(payload.result.buffer)
      // setBuffer already calls repaint(); cursor placement below may
      // override the default end-of-buffer cursor that setBuffer parks at.
    }
    if (payload.result.cursor) {
      this.buf.row = payload.result.cursor.row
      this.buf.col = payload.result.cursor.col
      if (this.started) this.repaint()
    }
    return payload.result.halt === true
  }

  // ── abort/quit FSM helpers ──────────────────────────────────────────────

  /** For tests / diagnostics. */
  fsmStateForTest(): FsmState {
    return this.fsmState
  }

  /**
   * The {@link InputCaptureStack} this controller routes ESC through
   * before the hook chain and the abort-quit FSM. Exposed so agent-
   * side / host-side overlays (the host countdown, future confirm
   * modals) can `push` onto it without taking a separate import on
   * the singleton — useful for tests that inject a fresh stack.
   */
  captureStack(): InputCaptureStack {
    return this.inputCaptureStack
  }

  /**
   * Drive the abort-quit FSM with an input and apply the resulting
   * effects to the editor / abortBus / footer. Returns the effects so
   * tests can assert on them without scraping side-effects.
   */
  private feedFsm(input: Parameters<typeof fsmStep>[1]): FsmEffect[] {
    const r = fsmStep(this.fsmState, input, this.fsmOptions)
    this.fsmState = r.state
    if (r.effects.length > 0) this.applyEffects(r.effects)
    return r.effects
  }

  private applyEffects(effects: FsmEffect[]): void {
    for (const e of effects) {
      switch (e.kind) {
        case "abort-turn": {
          // Forward to the abort bus. The bus is idempotent - if no turn
          // is in flight, this is a no-op.
          if (this.abortBus.isTurnInFlight()) {
            this.abortBus.requestAbort({ kind: "user-key", key: "Ctrl+C" })
          }
          break
        }
        case "show-armed": {
          this.armedSource = e.source
          this.armedExpiresAt = e.expiresAt
          this.repaintArmedFooter()
          this.startArmedTimers(e.expiresAt)
          break
        }
        case "hide-armed": {
          this.armedSource = null
          this.armedExpiresAt = 0
          this.stopArmedTimers()
          // Drop ONLY the armed-quit layer. Any base content (quota row,
          // last-warning, etc.) on lower-priority layers re-emerges via
          // composition. Pre-Bug-2801 this called `setFooterLines([])`
          // which blew away the aggregator's content.
          this.clearFooterLayer(FOOTER_LAYER_ARMED)
          break
        }
        case "quit":
          this.finishQuit(e.reason)
          // Only Ctrl+C has a hard exit guarantee for a hung transport.
          setImmediate(() => this.exitFn(0))
          break
      }
    }
  }

  private finishQuit(reason: QuitReason): void {
    this.fsmState = { kind: "quitting", reason }
    this.stopArmedTimers()
    this.clearFooterLayer(FOOTER_LAYER_ARMED)
    this.emit("quit", reason)
    this.emit("cancel", reason)
  }

  private startArmedTimers(expiresAt: number): void {
    this.stopArmedTimers()
    if (this.armedTickMs > 0) {
      this.armedTicker = setInterval(() => {
        // Repaint the countdown. The natural-expiry tick is delivered
        // via `armedExpireTimer` below, so this just refreshes the
        // visible "Xs" digit.
        this.repaintArmedFooter()
      }, this.armedTickMs)
      ;(this.armedTicker as { unref?: () => void }).unref?.()
    }
    const remainingMs = Math.max(0, expiresAt - this.nowFn())
    this.armedExpireTimer = setTimeout(() => {
      this.armedExpireTimer = null
      // Feed the FSM a `tick` at expiresAt. The FSM transitions
      // armed → idle and emits hide-armed (which `applyEffects` will
      // route back to `setFooterLines([])` and stop the painter).
      this.feedFsm({ kind: "tick", at: this.nowFn() })
    }, remainingMs)
    ;(this.armedExpireTimer as { unref?: () => void }).unref?.()
  }

  private stopArmedTimers(): void {
    if (this.armedTicker !== null) {
      clearInterval(this.armedTicker)
      this.armedTicker = null
    }
    if (this.armedExpireTimer !== null) {
      clearTimeout(this.armedExpireTimer)
      this.armedExpireTimer = null
    }
  }

  private repaintArmedFooter(): void {
    if (this.armedSource === null) return
    const line = formatArmedFooter({
      source: this.armedSource,
      expiresAt: this.armedExpiresAt,
      now: this.nowFn(),
    })
    // Paint into our OWN layer (priority 100). When the countdown
    // expires (`line === null`) the layer is cleared, revealing any
    // base content below. Composition is decided in `composeFooter`.
    if (line === null) {
      this.clearFooterLayer(FOOTER_LAYER_ARMED)
    } else {
      this.setFooterLayer(FOOTER_LAYER_ARMED, [line], { priority: FOOTER_PRIORITY_ARMED })
    }
  }

  /**
   * Signal that an agent turn has started. The REPL calls this right
   * before dispatching the user's prompt to the agent. The FSM
   * transitions idle/armed → working; effects (hide-armed if armed)
   * are applied.
   */
  notifyTurnStart(): void {
    this.feedFsm({ kind: "turn-start", at: this.nowFn() })
  }

  /**
   * Signal that an agent turn has ended (success / error / aborted).
   * The FSM transitions working → idle; if a Ctrl+C-driven abort had
   * already pushed us into `armed:post-abort`, we stay armed.
   */
  notifyTurnEnd(): void {
    this.feedFsm({ kind: "turn-end", at: this.nowFn() })
  }

  /**
   * Schedule a coalesced `"input"` emission. Safe to call on every
   * {@link repaint} - when the buffer text hasn't changed since the last
   * emission the timer callback skips the emit.
   *
   * Listeners receive `{text, seq}`. `seq` is monotonic so listeners can
   * discard stale snapshots cheaply.
   *
   * @internal
   */
  private scheduleInputEmit(): void {
    if (this.inputDebounce) clearTimeout(this.inputDebounce)
    if (this.inputDebounceMs <= 0) {
      // Synchronous mode - used by tests that don't want to drive timers.
      this.fireInputEvent()
      return
    }
    this.inputDebounce = setTimeout(() => {
      this.inputDebounce = null
      this.fireInputEvent()
    }, this.inputDebounceMs)
  }

  private fireInputEvent(): void {
    const text = this.buf.toString()
    if (text === this.lastEmittedInputText) return
    this.lastEmittedInputText = text
    this.inputSeq += 1
    // Emitter is synchronous BUT we never call it on the keystroke path -
    // the only callers are the debounce timer above and the synchronous
    // shortcut for tests. A slow listener here delays the NEXT debounce
    // window, never the next keystroke.
    this.emit("input", { text, seq: this.inputSeq })
  }

  /**
   * Broadcast `editor.buffer.changed` on the plugin bus when text changed
   * since the last emit. Plugin handlers run on the next microtask
   * (broadcast-async), so this is safe to call from the keystroke pump.
   *
   * Dedup is essential: every `repaint()` call lands here, including ones
   * triggered by cursor-only navigation, status-row updates, and
   * `setFooterLines` — but only ones where the buffer text actually
   * changed should wake the overlay's re-render path. Without dedup, a
   * spinner tick would cause N plugin invocations per second.
   *
   * @internal
   */
  private fireBufferChangedHook(): void {
    if (!this.hooks) return
    const text = this.buf.toString()
    if (text === this.lastEmittedBufferText) return
    this.lastEmittedBufferText = text
    this.navigatedDraft = undefined
    try {
      this.hooks.emitAsync("editor.buffer.changed", {
        ...(this.suppressCompletions && { suppressCompletions: true }),
        text,
        cursor: { row: this.buf.row, col: this.buf.col },
      })
    } catch (e) {
      // broadcast-async should never throw, but defend against bus
      // declaration mismatches and similar host-side failures so the
      // keystroke pump cannot be wedged by a misconfigured bus.
      process.stderr.write(
        `[editor-controller] editor.buffer.changed emit threw: ${
          e instanceof Error ? e.message : String(e)
        }\n`,
      )
    }
  }

  /** Current monotonic input sequence (mostly for tests). */
  inputSequence(): number {
    return this.inputSeq
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stdin.setEncoding("utf8")
    this.stdin.resume()
    this.stdin.setRawMode(true)
    this.output.write(
      "\x1b[?2004h" +
        KITTY_KEYBOARD_ENABLE +
        XTERM_FORMAT_OTHER_KEYS_ENABLE +
        XTERM_MODIFY_OTHER_KEYS_ENABLE,
    )
    this.stdin.on("data", this.onDataBound)
    installCleanupHooksOnce()
    activeControllers.add(this)
    this.repaint()
  }

  stop(): void {
    if (!this.started) return
    this.started = false
    if (this.inputDebounce) {
      clearTimeout(this.inputDebounce)
      this.inputDebounce = null
    }
    if (this.resizeDebounceTimer) {
      clearTimeout(this.resizeDebounceTimer)
      this.resizeDebounceTimer = null
    }
    // Tear down the abort-quit FSM's recurring painter + expiry timer.
    this.stopArmedTimers()
    this.stdin.off("data", this.onDataBound)
    this.dispatcher.dispose()
    this.output.write(
      XTERM_MODIFY_OTHER_KEYS_DISABLE +
        XTERM_FORMAT_OTHER_KEYS_DISABLE +
        KITTY_KEYBOARD_DISABLE +
        "\x1b[?2004l",
    )
    this.stdin.setRawMode(false)
    this.stdin.pause()
    activeControllers.delete(this)
  }

  /**
   * Last-ditch terminal restore for signal/exit handlers. Idempotent and
   * swallows errors; do not call from normal control flow - use {@link stop}.
   * @internal
   */
  emergencyRestore(): void {
    if (!activeControllers.has(this)) return
    activeControllers.delete(this)
    if (this.resizeDebounceTimer) {
      clearTimeout(this.resizeDebounceTimer)
      this.resizeDebounceTimer = null
    }
    try {
      this.output.write(
        XTERM_MODIFY_OTHER_KEYS_DISABLE +
          XTERM_FORMAT_OTHER_KEYS_DISABLE +
          KITTY_KEYBOARD_DISABLE +
          "\x1b[?2004l",
      )
    } catch {
      // ignore
    }
    try {
      if (this.stdin.isTTY) this.stdin.setRawMode(false)
    } catch {
      // ignore
    }
  }

  /** For diagnostics/tests. */
  buffer(): EditorBuffer {
    return this.buf
  }

  /**
   * Wire mode-cycling shortcuts.
   *
   * - `forward` is invoked on Shift+Tab (legacy `ESC[Z` and CSI-u tab+shift).
   * - `backward` is invoked on Ctrl+Shift+Tab (CSI-u tab with ctrl+shift).
   *
   * Pass `null` to detach. Mirrors {@link RawInput.setModeCycleHandlers} so
   * the live-area REPL can offer the same Shift+Tab UX as the legacy REPL.
   */
  setModeCycleHandlers(forward: (() => void) | null, backward: (() => void) | null): void {
    this.cycleForward = forward
    this.cycleBackward = backward
  }

  /**
   * Wire the Alt+M interrupt-and-apply-mode shortcut.
   *
   * Alt+M arrives as `ESC m` in raw terminal mode (no kitty protocol
   * needed). When wired:
   *
   *   - If the REPL/agent is mid-turn AND a mode toggle is pending
   *     delivery, the handler aborts the in-flight request and
   *     immediately starts a new user turn carrying only the
   *     `<ma::agent::mode-change>` attachment. The model gets the new mode
   *     without a user round-trip.
   *   - If nothing is pending, the handler is a no-op (the caller
   *     decides whether to flash the live area or just ignore).
   *
   * Pass `null` to detach. The raw `m` byte is consumed either way
   * when this handler is wired : no literal `m` is inserted into the
   * buffer.
   */
  setModeInterruptHandler(handler: (() => void) | null): void {
    this.modeInterrupt = handler
  }

  /**
   * Wire the clear-mode gesture: Backspace or forward Delete on a strictly
   * empty buffer. The first press after the last char is gone clears the
   * mode. It never fires while an overlay owns input, while the submit-queue
   * nav or an `editor.key` modal (ask-user) claims the key, or when the key
   * dismissed the armed quit modal. Pass `null` to detach. Unwired, the key
   * is a no-op.
   */
  setModeClearHandler(handler: (() => void) | null): void {
    this.modeClear = handler
  }

  /**
   * Wire the submit-queue navigation hook (see {@link queueKeyHandler}).
   * The REPL passes a handler that owns the dequeue / remove /
   * dequeue-all overlay; the editor consults it before its default
   * handling of ArrowUp / ArrowDown / Enter / Escape / printable keys.
   *
   * Pass `null` to detach (queue nav off, default key handling restored).
   */
  setQueueKeyHandler(handler: QueueKeyHandler | null): void {
    this.queueKeyHandler = handler
  }

  /**
   * Offer a single canonical key to the {@link queueKeyHandler}. Returns
   * `true` when the host claimed it (caller skips its default handling).
   * When the host returns a replacement `buffer`, it is applied via
   * {@link setBuffer} (cursor parks at end). Safe to call on every
   * eligible keystroke: a no-op (returns false) when no handler is wired.
   */
  private tryQueueNav(key: string): boolean {
    if (!this.queueKeyHandler) return false
    const ctx: QueueKeyContext = { buffer: this.buf.toString(), atTop: this.cursorAtTop() }
    let r: QueueKeyResult
    try {
      r = this.queueKeyHandler(key, ctx)
    } catch (e) {
      process.stderr.write(
        `[editor-controller] queueKeyHandler threw on key "${key}": ${
          e instanceof Error ? e.message : String(e)
        }\n`,
      )
      return false
    }
    if (!r.handled) return false
    if (r.buffer !== undefined) this.setBuffer(r.buffer)
    return true
  }

  /**
   * True when the cursor is on the FIRST visual row of the buffer
   * (logical row 0 AND wrap-chunk 0). Mirrors the `isAtTop` test the
   * history plugin runs on the `editor.key` payload, computed here so
   * {@link tryQueueNav} can pass it in {@link QueueKeyContext}.
   */
  private cursorAtTop(): boolean {
    if (this.buf.row !== 0) return false
    const cols = (this.output as { columns?: number }).columns
    if (!cols || cols <= 0) return true
    const line = this.buf.lines[0] ?? ""
    const promptW = this.renderer.promptDisplayWidthForRow(0)
    const spans = this.renderer.layoutSpans(this.buf, 0)
    return computeCursorVisualPos(line, this.buf.col, promptW, cols, spans).visualRow === 0
  }

  /**
   * Wire a fresh-prompt builder for {@link submit}'s commit-render
   * call. Closes the prompt-prefix race where a mode toggle
   * immediately before Enter could leave the cached
   * `this.renderer.prompt` one repaint behind. See
   * {@link commitPromptBuilder}.
   *
   * Pass `null` to detach (falls back to the cached prefix).
   */
  setCommitPromptBuilder(builder: (() => string) | null): void {
    this.commitPromptBuilder = builder
  }

  /**
   * Update the prompt prefix shown by the editor. Repaints immediately so
   * the new label appears on the next frame. Useful when the active mode
   * changes (e.g. switching to ASK colors the prompt) without forcing the
   * caller to tear down and recreate the controller.
   */
  setPrompt(prompt: string, continuationPrompt?: string): void {
    this.renderer.setPrompt(prompt, continuationPrompt)
    if (this.started) this.repaint()
  }

  /**
   * Enable or disable visible rendering of invisible characters
   * (spaces as `·`, tabs as `→`, line-ends as `↵`). Repaints
   * immediately.
   *
   * Called by the REPL on startup (env var / CLI flag), on mode change
   * (when a mode declares `editorShowHidden: true`), and can be called
   * directly by test harnesses.
   *
   * Runtime toggle keybinding: Ctrl+backslash (sends `\x1c` in raw mode,
   * or `\x1b[92;5u` via the kitty keyboard protocol).
   */
  setShowHidden(v: boolean): void {
    this.renderer.setShowHidden(v)
    this.refreshSpans()
  }

  /** Compute the chip spans again and repaint (a chip label came or went). */
  refreshSpans(): void {
    this.buf.invalidateSpans()
    if (this.started) this.repaint()
  }

  /**
   * Show or clear a single status line above the editor prompt. When set,
   * the live area grows by one row so the spinner/status doesn't fight the
   * prompt for screen real estate.
   */
  setStatus(text: string | readonly string[] | null): void {
    // A string is one row. An array is the rows of the live tool tree.
    const next: readonly string[] | null =
      text == null ? null : typeof text === "string" ? [text] : [...text]
    const filled = next != null && next.some((row) => row.length > 0)
    if (filled) this.statusRowReserved = true
    if (statusRowsEqual(this.statusLines, next)) return
    this.statusLines = next
    this.liveBatch.request()
  }

  /**
   * Run `fn` as one live-area frame. Inside it, `setStatus`,
   * `setFooterLines` and `setDecorationLines` only store their rows. One
   * repaint runs at the end of the outer batch. The frame clock uses it, so
   * all clocks of one frame change in one paint. Stream writes are not held.
   */
  batch(fn: () => void): void {
    this.liveBatch.run(fn)
  }

  /**
   * Start one frame: the compositor holds the scrollback bytes that follow.
   * {@link endFrame} paints them with the live area, in one write. The live
   * tool tree uses it, so the row of an ended call goes away in the same
   * frame as the block of that call reaches the scrollback.
   */
  beginFrame(): void {
    if (this.started) this.compositor.beginStreamHold?.()
  }

  /** End the frame of {@link beginFrame}: paint the held bytes and the live area. */
  endFrame(): void {
    if (this.started) this.repaint()
  }

  /**
   * Handle a terminal resize (SIGWINCH).
   *
   * A window-edge DRAG fires one SIGWINCH per intermediate column, and each
   * synchronous repaint of a near-viewport-tall live area can leave a
   * reflow residue frozen in scrollback: when the terminal reflows our
   * pre-wrapped full-width lines at a narrower width, the live area's
   * physical height grows and its top rows scroll ABOVE the viewport into
   * permanent scrollback before we are even notified. The compositor's
   * relative erase (`ESC[nA` + `ESC[J`) cannot reach above the viewport
   * top, so those rows remain. Repainting on every step of a drag stacks
   * one such residue per column = dozens of duplicate live areas.
   *
   * Fix: coalesce. Arm a trailing timer and repaint ONCE, `resizeDebounceMs`
   * after the LAST resize, so a continuous drag collapses to a single
   * repaint at the final geometry (measured on a 120→48 drag: 25 leaked
   * copies at 0ms, 10 at 80ms, 0 at the 150ms default). The compositor
   * already emits nothing on each
   * intermediate SIGWINCH (its own HARD RULE), so the only cost of waiting
   * is that the live area visually settles a few ms after the drag stops.
   *
   * `resizeDebounceMs === 0` keeps the legacy synchronous behavior (one
   * repaint per resize), used by tests that assert that contract.
   */
  notifyResize(): void {
    if (!this.started) return
    // Arm compositor stream-hold so model/mdstream chunks mid-drag do
    // not erase+redraw the live area at every intermediate column
    // (MA-481485). Released by the trailing setLiveArea from repaint().
    this.compositor.beginStreamHold?.()
    this.compositor.notifyResize?.()
    if (this.resizeDebounceMs <= 0) {
      this.repaintResized()
      return
    }
    if (this.resizeDebounceTimer) clearTimeout(this.resizeDebounceTimer)
    this.resizeDebounceTimer = setTimeout(() => {
      this.resizeDebounceTimer = null
      if (this.started) this.repaintResized()
    }, this.resizeDebounceMs)
  }

  /** Draw for the new size. Then the owner of an open panel can size its view again. */
  private repaintResized(): void {
    this.repaint()
    if (this.panel.keys !== null) this.dispatchKeyHook("Resize")
  }

  /** The status rows. One row for a spinner status; more for the tool tree. */
  private statusLines: readonly string[] | null = null
  private statusRowReserved = false
  /**
   * Decoration rows rendered between the status row and the editor prompt.
   * Used by the REPL to surface the queued-message buffer above the input
   * (so the user sees that messages they pressed Enter on are pending
   * injection at the next safe boundary in the agent loop). Each entry is
   * one already-styled line; the editor never interprets them as content,
   * just slots them into the live area and bumps the cursor row offset.
   */
  private decorationLines: string[] = []
  /**
   * Plugin-supplied style spans over the full buffer string (code-point
   * offsets, `\n` counts as 1). Per-source layers (Bug-2801 analogue of footer
   * layers); see {@link BufferStyleLayers}. Cleared on buffer clear / submit /
   * overlay open-close.
   */
  private readonly bufferStyleLayers = new BufferStyleLayers()

  /**
   * Active modal-overlay owner id, or `null` when the prompt is live.
   *
   * Set via {@link openOverlay} (host wiring for the `editor.overlay.open`
   * channel) and cleared via {@link closeOverlay}. While non-null the editor
   * is in MODAL-OWNED mode:
   *
   *  - the prompt row + cursor are NOT rendered (the overlay owns the screen
   *    via its footer paint), so the user never sees a phantom blinking
   *    prompt underneath the overlay;
   *  - {@link submit} is a no-op, so a stray Enter can't flush the typed
   *    `/cmd` line to scrollback;
   *  - every printable char + Backspace is dispatched through the
   *    `editor.key` hook (instead of mutating `buf`), so the overlay drives
   *    its own text input from an internal draft rather than the shared
   *    prompt buffer.
   *
   * This is the capability the host's ask-user modal already had (priority
   * key capture + prompt suppression), now exposed to plugin command TUIs
   * over the bus. See `src/plugins/hooks/channels.ts` `editor.overlay.*`.
   *
   * The text above is the modal. An overlay can also be a PANEL above the
   * prompt: {@link panel} holds its key mode and the saved draft.
   */
  private overlayOwner: string | null = null
  private readonly panel: PanelMode

  /** True while an overlay (a modal or a panel) is open. */
  isOverlayOwned(): boolean {
    return this.overlayOwner !== null
  }

  /** True only when `owner` holds the current overlay. */
  isOverlayOwner(owner: string): boolean {
    return this.overlayOwner === owner
  }

  /**
   * Take modal ownership of the input line for `owner`. Hides the prompt,
   * blocks submit, and routes all keys to the overlay. No-op if the same
   * owner is already active; a different owner REPLACES the current one
   * (last-open-wins, matching the single-active-overlay invariant). Clears
   * the prompt buffer so a half-typed `/cmd` fragment doesn't resurface when
   * the overlay later closes.
   *
   * With `mode: "panel"` the prompt stays on the screen and the draft is
   * saved. A second open by the same owner changes only the `keys`.
   */
  openOverlay(owner: string, opts?: OverlayOpts): void {
    this.changeOverlay(owner, opts)
  }

  /**
   * Release modal ownership held by `owner`. Owner-checked + idempotent: a
   * close from a non-owner (or when nothing is owned) is ignored, so a stale
   * handler can't tear down a different overlay. Restores the prompt row +
   * cursor on the next repaint. The draft that a panel saved comes back with
   * its cursor, but `draft: "keep"` leaves the buffer of a panel as it is.
   */
  closeOverlay(owner: string, opts?: OverlayCloseOpts): void {
    if (this.overlayOwner === null || this.overlayOwner !== owner) return
    this.changeOverlay(null, opts)
  }

  private changeOverlay(owner: string | null, opts?: OverlayOpts & OverlayCloseOpts): void {
    const change = this.panel.change(owner !== null, this.overlayOwner === owner, opts)
    if (change === "same") return
    this.overlayOwner = owner
    this.footerLayers.setPicker(null, true)
    if (change === "buffer") {
      this.clearAllBufferStyleLayers()
      this.viewportTop = 0
    }
    if (this.started) this.repaint()
  }

  /** True when the text keys go to the overlay: a modal, or a panel with the keys `panel`. */
  overlayTakesKeys(): boolean {
    return this.panel.takesKeys
  }

  /** True when `Esc` and `Enter` go to the overlay: each one, but not the keys `none`. */
  overlayTakesEsc(): boolean {
    return this.panel.takesEsc
  }

  /** True when the prompt rows are hidden: a modal only. */
  overlayHidesPrompt(): boolean {
    return this.panel.hidesPrompt
  }

  /** Set the rows of the open panel. `null` removes them. Nothing without a panel. */
  setRewindPanel(view: RewindPanelView | null): void {
    if (this.panel.setView(view) && this.started) this.liveBatch.request()
  }

  /** Wire the host facts of the `editor.key` payload. */
  setKeyFacts(read: () => KeyFacts): void {
    this.panel.setKeyFacts(read)
  }

  /** Keep the text that {@link onEscPending} gives. An empty text turns the hint off. */
  setEscHint(text: string): void {
    this.panel.setEscHint(text)
  }

  /** `listener` gets the hint text when the double-Esc timer starts. */
  onEscPending(listener: (text: string) => void): void {
    this.panel.onEscPending(listener)
  }

  /**
   * Put a text that the host gives back (a stopped prompt) before the saved
   * draft. False when no panel with the keys `panel` or `editor` is open.
   */
  prependToSavedDraft(text: string): boolean {
    if (!this.panel.prependToSavedDraft(text)) return false
    if (this.started) this.repaint()
    return true
  }

  /**
   * Set decoration rows to be drawn between the status row and the prompt.
   * Pass `[]` to clear. Triggers a repaint when the array contents change
   * (shallow string compare); a no-op otherwise so the live area doesn't
   * flicker when the REPL polls the queue at unchanged steady state.
   *
   * Decoration rows count against the editor's live-height budget - they
   * shrink the editor's available rows by `lines.length`. Callers should
   * keep the queue display compact (one row per queued item, plus an
   * optional header) on small terminals.
   */
  /**
   * Replace the editor buffer with the given text and repaint. Used by the
   * abort flow (`runReplLiveArea` → `handleAbort`) to restore the prompt
   * the user just sent so they can edit and resubmit it. Cursor lands at
   * the end of the inserted text - same place users expect to be after a
   * paste, since the typical follow-up is "tweak and resubmit".
   *
   * Multi-line text is split on `\n` and inserted line-by-line with
   * `EditorBuffer.newline()` between segments, mirroring how bracketed
   * paste handling works elsewhere in this controller.
   */
  setBuffer(text: string): void {
    fillBuffer(this.buf, text)
    // Replacing the buffer invalidates absolute style offsets; drop them.
    this.clearAllBufferStyleLayers()
    if (this.started) this.repaint()
  }

  /**
   * Install buffer style spans for live paint (and for the next submit's
   * commitLines).
   *
   * Prefer {@link setBufferStyleLayer} when multiple plugins paint concurrently.
   * This method is the back-compat sugar: it writes the
   * {@link BUFFER_STYLE_SOURCE_DEFAULT} layer only. Pass `[]` to clear the
   * default layer (other sources keep their spans). See `editor.buffer.styles`
   * and {@link BufferStyleSpan}.
   */
  setBufferStyles(spans: BufferStyleSpan[]): void {
    this.setBufferStyleLayer(BUFFER_STYLE_SOURCE_DEFAULT, spans)
  }

  /**
   * Replace one producer's buffer-style layer and recompose. Empty `spans`
   * clears that source only (other producers' highlights remain). Unknown
   * empty sources are a silent no-op.
   */
  setBufferStyleLayer(source: BufferStyleSourceId, spans: BufferStyleSpan[]): void {
    if (!this.bufferStyleLayers.setLayer(source, spans)) return
    this.renderer.setStyles(this.bufferStyleLayers.peekComposed())
    if (this.started) this.repaint()
  }

  /** Remove one producer's layer. Equivalent to `setBufferStyleLayer(id, [])`. */
  clearBufferStyleLayer(source: BufferStyleSourceId): void {
    this.setBufferStyleLayer(source, [])
  }

  /** Drop every style layer (submit / setBuffer / overlay). */
  private clearAllBufferStyleLayers(): void {
    if (!this.bufferStyleLayers.clearAll()) return
    this.renderer.setStyles([])
  }

  /** Current composed buffer style spans (copy). For tests / diagnostics. */
  getBufferStyles(): BufferStyleSpan[] {
    return this.bufferStyleLayers.getComposed()
  }

  /**
   * Install a synchronous paste interceptor: a non-null result replaces the
   * paste. Pass `undefined` to remove it. Kept for one release as an adapter:
   * it is a {@link pasteHooks} hook at priority 90 (the media slot). With
   * this adapter and the async-image adapter, Ctrl+V runs the interceptor
   * two times: one time on "" and one time on the clipboard text.
   * @deprecated Register a hook on {@link pasteHooks}.
   */
  setPasteInterceptor(fn: ((pasted: string) => string | null) | undefined): void {
    this.pasteHooks.setSlot("legacy.interceptor", fn ? interceptorHook(fn) : undefined)
  }

  /**
   * Install a Ctrl+V clipboard-paste handler (see {@link clipboardPaste}).
   * Pass `undefined` to remove it. The host wires this so Ctrl+V pulls the
   * system clipboard (text or image) even on terminals/OSes where the native
   * paste shortcut (Cmd+V) never reaches the process. Returned text is routed
   * through the same insert path as a bracketed paste.
   */
  setClipboardPasteHandler(fn: (() => string | null) | undefined): void {
    this.clipboardPaste = fn
  }

  /**
   * Async clipboard-image fallback for a blank paste; `undefined` removes it.
   * Kept for one release as an adapter: a {@link pasteHooks} hook at priority
   * 89 that defers to `fn` (`editor/async-paste-runner.ts`). With the
   * interceptor adapter too, Ctrl+V runs the interceptor two times (see
   * {@link setPasteInterceptor}).
   * @deprecated Register a hook on {@link pasteHooks} (see `paste/media-paste.ts`).
   */
  setAsyncClipboardImageHandler(fn: (() => Promise<string | null>) | undefined): void {
    this.pasteHooks.setSlot("legacy.async-image", fn ? asyncImageHook(fn) : undefined)
  }

  setDecorationLines(lines: string[]): void {
    if (
      lines.length === this.decorationLines.length &&
      lines.every((l, i) => l === this.decorationLines[i])
    ) {
      return
    }
    this.decorationLines = [...lines]
    if (this.started) this.liveBatch.request()
  }

  /**
   * Footer rows rendered BELOW the editor input in the live area. Used
   * by plugin-contributed live-area slots that want to surface ambient
   * status (quota %, git state, background-job progress) without
   * competing with what the user is typing.
   *
   * Each entry is one already-styled line. Empty array clears. Footer
   * rows count against the editor's live-height budget - they shrink
   * the editor's available rows by `lines.length`. Callers should keep
   * the footer compact (one row is the common case).
   */
  // ----------------------------- footer layers -----------------------------
  //
  // Multiple unrelated producers paint into the footer band: the plugin
  // scheduler / diagnostic aggregator (the "quota row" and last-warning
  // summary), and the abort-quit FSM (the armed-quit overlay). Earlier
  // designs gave both producers a SINGLE mutable `footerLines: string[]`
  // field reachable through `setFooterLines(lines)`. Last writer won. When
  // the FSM dismissed the armed overlay it called `setFooterLines([])`
  // which BLEW AWAY the aggregator's content; the aggregator was not
  // notified to re-emit, so the quota row stayed gone until the next
  // periodic refresh (see Bug 2801).
  //
  // The fix is a small layer-stack model:
  //   - Each producer owns a stable {@link FooterLayerId} and mutates
  //     ONLY its own layer via {@link setFooterLayer} / {@link clearFooterLayer}.
  //   - Layers compose by priority: the highest-priority non-empty layer
  //     wins composition (overlay semantics — clearing an upper layer
  //     reveals the one below).
  //   - {@link setFooterLines} stays as the back-compat sugar mapping to
  //     the {@link FOOTER_LAYER_DEFAULT} layer at priority 0, so the
  //     plugin aggregator and any other legacy callers keep working
  //     without changes.
  //   - The armed-quit FSM uses {@link FOOTER_LAYER_ARMED} at priority
  //     {@link FOOTER_PRIORITY_ARMED}, leaving room for future
  //     intermediate overlays (slash-menu completion bar, mid-prompt
  //     command surface, etc.).
  //
  // Dedup is at the COMPOSED-output level so a mutation to an OBSCURED
  // layer does NOT trigger a repaint (no flicker, no work).

  private readonly footerLayers = new FooterLayers(() => {
    if (this.started) this.liveBatch.request()
  })

  /**
   * Set / replace a footer LAYER. Multiple producers can paint into the
   * footer band side-by-side; each owns a stable layer id and the
   * highest-priority non-empty layer wins composition.
   *
   * Passing `lines: []` is equivalent to {@link clearFooterLayer}: the
   * layer becomes invisible and the next-highest non-empty layer below
   * re-emerges.
   *
   * `opts.priority` is captured on first set and reused on subsequent
   * calls that omit it; pass it explicitly when the producer "owns" a
   * known z-index (e.g. the armed-quit FSM pins
   * {@link FOOTER_PRIORITY_ARMED}).
   *
   * Triggers a repaint iff the COMPOSED footer changed; a no-op
   * otherwise. Mutating an obscured layer is silent.
   */
  setFooterLayer(layerId: FooterLayerId, lines: string[], opts?: SetFooterLayerOptions): void {
    this.footerLayers.set(layerId, lines, opts)
  }

  /**
   * Remove a footer LAYER entirely. Equivalent to
   * `setFooterLayer(id, [])`. Unknown ids are a silent no-op (no
   * repaint).
   */
  clearFooterLayer(layerId: FooterLayerId): void {
    this.footerLayers.clear(layerId)
  }

  /**
   * Set footer rows (back-compat shim).
   *
   * Routes to {@link setFooterLayer} on the {@link FOOTER_LAYER_DEFAULT}
   * layer at priority 0. Existing callers (the plugin scheduler /
   * diagnostic aggregator) keep working unchanged; their content shows
   * up at the bottom of the layer stack and is obscured (but not
   * destroyed) by any higher-priority overlay (e.g. the armed-quit
   * footer).
   *
   * Pass `[]` to clear the default layer. The default layer is fully
   * independent of any other layer the host may have pushed.
   */
  setFooterLines(lines: string[]): void {
    this.setFooterLayer(FOOTER_LAYER_DEFAULT, lines, { priority: 0 })
  }

  /**
   * Pure: compose the visible footer by picking the highest-priority
   * non-empty layer. Multi-line layers are returned in full (so a
   * future layer that wants 2 rows still composes correctly). Returns
   * a fresh array; the caller may freely mutate it.
   *
   * @internal Exposed for unit-test stability assertions.
   */
  composeFooter(): string[] {
    return this.footerLayers.compose(this.output, this.overlayHidesPrompt()).lines
  }

  // ----------------------------- internals -----------------------------

  private submit(): void {
    // While an overlay takes Enter (not a panel with the keys "none"), Enter belongs to the
    // overlay, not the prompt. Block submit so a stray Enter can never flush
    // the typed `/cmd` line (or anything else) to scrollback as a user turn.
    // The overlay's `editor.key` handler is what acts on Enter.
    if (this.overlayTakesEsc()) return
    const text = this.buf.toString()
    // Render the FULL buffer (not the viewport window) so multiline
    // submissions are preserved verbatim in scrollback. The HOST decides
    // WHEN to flush these lines : deferred to turn-start (or tool-boundary
    // drain time for queued items) so a queued prompt does NOT appear in
    // BOTH the scrollback AND the queue widget at the same time (Bug 393).
    // The submit event carries the lines so the host doesn't re-render.
    //
    // When the buffer is empty (`buf.lines.length === 0`), commitLines is
    // an empty array : the host's flusher no-ops, preserving the prior
    // "empty submits are silently ignored" semantics.
    let commitLines: string[] = []
    if (this.buf.lines.length > 0) {
      // Race-defense: if the host wired `setCommitPromptBuilder`,
      // re-fetch the prompt prefix right now. Swap it into the
      // renderer just for this render call, then restore the previous
      // cached value so the live editor's next repaint paints with
      // the same byte-stable string. This closes the case where a
      // mode toggle's repaint subscriber raced with the Enter keypress
      // and the cached `this.prompt` was one tick behind the
      // `<ma::agent::mode-change>` attachment that's about to ship.
      let savedPrompt: string | null = null
      if (this.commitPromptBuilder) {
        const current = this.renderer.getPrompt()
        const fresh = this.commitPromptBuilder()
        if (fresh !== current) {
          savedPrompt = current
          this.renderer.setPrompt(fresh)
        }
      }
      try {
        // Bake current styles into commitLines so scrollback keeps the
        // purple/blue mention (etc.) styling the user saw while typing.
        const rendered = this.renderer.render(this.buf, {
          firstRow: 0,
          rowCount: this.buf.lines.length,
          styles: this.bufferStyleLayers.peekComposed(),
        })
        commitLines = rendered.lines
      } finally {
        if (savedPrompt !== null) this.renderer.setPrompt(savedPrompt)
      }
    }
    this.buf.clear()
    this.clearAllBufferStyleLayers()
    this.viewportTop = 0
    this.repaint()
    this.emit("submit", text, commitLines, new Date())
  }

  private repaint(): void {
    // Coalesced "input" event broadcast. Cheap (the timer is reset each
    // call; the actual emit only fires `inputDebounceMs` after the LAST
    // repaint). The fire path skips when buffer text is unchanged, so
    // cursor-only repaints don't generate spurious events.
    if (this.started) this.scheduleInputEmit()
    // Plugin-channel emit for `editor.buffer.changed`. Undebounced so
    // overlays (slash-menu, autocomplete, etc.) can re-render in lock-
    // step with the keystroke pump. Dedup'd internally — cursor-only
    // repaints don't trigger it.
    this.fireBufferChangedHook()
    // MA-481485: while a trailing resize coalesce is armed, do not paint
    // the live area. `notifyResize` only debounced *its own* timer; the
    // status spinner (LiveAreaStatusController ~8fps → setStatus),
    // decoration, and footer paths still called `repaint()` immediately
    // and forced `setLiveArea` on intermediate drag columns, stacking
    // reflow residue into scrollback — the same class of leak
    // `resizeDebounceMs` was meant to kill. State mutations
    // (statusLine, decorationLines, footer layers, buffer) still land
    // above; the trailing timer's single `repaint()` reads them at the
    // final geometry.
    if (this.resizeDebounceTimer !== null) return
    const cols = (this.output as { columns?: number }).columns
    // Single source of truth (stacked-paste-frames bug, Aug 21 2026): the
    // renderer wrapped `lines` at THIS cols; pin it on the compositor so
    // its erase walk-up (`effectiveColumns`) measures wrap rows at the
    // same width instead of re-reading output.columns / $COLUMNS, which
    // can disagree under PTY wrappers (asciinema / script(1)) and stack
    // ghost frames into scrollback on every repaint of a large paste.
    if (typeof cols === "number" && cols > 0) this.compositor.setDrawColumns?.(cols)
    // After the first status, keep the band reserved so the prompt stays still.
    const statusReserved = this.statusRowReserved
    const footer = this.footerLayers.compose(
      this.output,
      this.overlayHidesPrompt(),
      this.suppressCompletions,
    )
    // Live-area invariant (compositor drawLiveSeq / MA-481485): every painted
    // row must stay ≤ cols cells so logical row count == physical row count.
    // Status already clamps; footer (diagnostic ⚠ lines with long JSON) and
    // decoration did not — terminal DECAWM wrap then desynced eraseLiveSeq and
    // duplicated status / scroll-indicator frames. Budget cols-1 when cols>1.
    const liveLineBudget = typeof cols === "number" && cols > 1 ? cols - 1 : (cols ?? 0)
    // A raw tab breaks the same invariant: the terminal moves it to the next
    // tab stop, but `displayWidth` counts 0 cells for it, so the row is wider
    // on screen than the clamp measured. Status, decoration and footer rows
    // get one space for each tab. (The editor rows expand tabs to tab stops
    // in `EditorRenderer`.)
    const clampLiveLine = (rawLine: string): string => {
      const line = rawLine.includes("\t") ? rawLine.replaceAll("\t", " ") : rawLine
      return !line || !cols || cols <= 0 || liveLineBudget <= 0
        ? line
        : truncateDisplayWidth(line, liveLineBudget)
    }
    const composedFooter = footer.lines.map(clampLiveLine)
    const decorationClamped = this.decorationLines.map(clampLiveLine)
    const footerRows = composedFooter.length + Number(composedFooter.length > 0)
    const statusRows = statusReserved ? Math.max(1, this.statusLines?.length ?? 0) + 1 : 0
    const cap = this.maxLiveHeight() - decorationClamped.length - statusRows
    const panel = this.panel.frame(this.output)
    const rows = panel ? panel.terminalRows : footer.rows
    const free = Math.max(1, cap - footerRows)
    const editorBudget = panel
      ? this.panel.editorBudget(free, liveAreaRowBudget(rows), panel.rows.length, footerRows)
      : free
    const status = statusReserved ? statusBand(this.statusLines ?? [""], clampLiveLine) : []

    // The modal owns the screen. Only spare rows can show tools or decorations.
    if (this.overlayHidesPrompt()) {
      const head = [...status, ...decorationClamped, ...(statusReserved ? [""] : [])]
      const spare = Math.max(0, footer.budget - composedFooter.length)
      const ownedLines = [...head.slice(0, spare), ...composedFooter]
      if (ownedLines.length !== this.compositor.liveHeight) {
        this.compositor.setLiveHeight(Math.max(1, ownedLines.length))
      }
      this.compositor.setLiveArea(ownedLines, { row: 0, col: 0 })
      return
    }

    // A panel that has the keys shows the saved draft. The live buffer is empty then.
    const dim = this.panel.dimDraft()
    const buf = dim?.buf ?? this.buf
    // An indicator needs its own row. Never replace the active input with it.
    const full = fitWindow(this.renderer, buf, cols, editorBudget, this.viewportTop)
    const { vTop, windowEnd } =
      full.vTop > 0 && editorBudget >= 2
        ? fitWindow(this.renderer, buf, cols, editorBudget - 1, this.viewportTop)
        : full
    this.viewportTop = vTop
    const editorWindow = Math.max(1, windowEnd - vTop)

    const { lines, cursor } = this.renderer.render(buf, {
      firstRow: vTop,
      rowCount: editorWindow,
      columns: cols,
      styles: dim?.styles ?? this.bufferStyleLayers.peekComposed(),
    })

    // Content is hidden above the viewport: show how much, with the mode prompt.
    const indicatorLine =
      vTop > 0 && editorBudget >= 2 ? scrollIndicator(this.renderer, vTop, cols) : null

    const frame = editorLayout({
      head: [...status, ...decorationClamped],
      statusGap: statusReserved,
      indicator: indicatorLine,
      lines,
      cursor,
      footer: composedFooter,
      defaultFooter: this.footerLayers.isDefault,
      pinnedFooter: footer.pinned,
      rows,
      columns: cols,
      hasInputBeforeCursor: buf.col > 0,
      panel: panel?.rows,
      panelCursor: panel?.cursorCol,
    })
    if (frame.lines.length !== this.compositor.liveHeight) {
      this.compositor.setLiveHeight(frame.lines.length)
    }
    this.compositor.setLiveArea(frame.lines, frame.cursor)
  }
}
