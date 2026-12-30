/**
 * Raw-stdin key dispatch for the {@link EditorController}: consumes the
 * pending byte stream and turns it into editor actions.
 *
 * Owns the byte-level state machine - the `pending` buffer, the
 * bracketed-paste mode flag, and the bare-Esc disambiguation timer -
 * and translates terminal input (control bytes, CSI sequences, kitty
 * CSI-u / xterm modifyOtherKeys encodings, bracketed pastes) into calls
 * on a narrow {@link KeyDispatchHost} interface implemented by the
 * controller. Extracted verbatim from `src/editor-controller.ts` so the
 * controller stays under the repo's `max-lines` budget; no behavior
 * changes.
 *
 * @module editor/key-dispatch
 */

import type { EscapeHatch, FsmInput, FsmState } from "../bus/abort-quit-fsm.ts"
import type { EditorBuffer } from "../input/editor-buffer.ts"
import type { InputCaptureStack } from "../input/input-capture-stack.ts"
import {
  findCsiEnd,
  hasModifier,
  isPrintableChar,
  isTypableKeyCode,
  parseCsiUKey,
  parseXtermOtherKey,
  trailingPrefixLength,
} from "../input/key-codec.ts"

import { stripEscapeSequences } from "../input/strip-escapes.ts"
import type { PasteHookRegistry, PasteSource } from "../paste/paste-hooks.ts"
import { AsyncPasteRunner } from "./async-paste-runner.ts"
import { PasteAssembler } from "./paste-assembler.ts"
import { BRACKETED_PASTE_START } from "./types.ts"

/**
 * The editor capabilities the key dispatcher drives. Implemented by
 * `EditorController` as a bag of bound closures; every member maps 1:1
 * onto controller state/behavior that pre-extraction code reached via
 * `this`. Kept narrow and documented so the byte-level pipeline can be
 * read (and tested) without the full controller in view.
 */
export interface KeyDispatchHost {
  /** The shared editor text buffer; the dispatcher edits it in place. */
  readonly buf: EditorBuffer
  /** The rapid-double-Ctrl+C escape hatch (spec rule 5). */
  readonly escapeHatch: EscapeHatch
  /** LIFO transient ESC capture stack; consulted before the hook chain. */
  readonly captureStack: InputCaptureStack
  /** Current abort-quit FSM state kind (e.g. "armed", "quitting"). */
  fsmKind(): FsmState["kind"]
  /** Drive the abort-quit FSM with one input; effects are applied by the host. */
  feedFsm(input: FsmInput): void
  /** Clock used for FSM timestamps (injectable in tests). */
  now(): number
  /**
   * Escape-hatch force-quit: tear down armed timers/footer, mark the FSM
   * quitting, and emit `quit`/`cancel` with reason `"escape-hatch"`.
   */
  forceQuitEscapeHatch(): void
  /** Broadcast `editor.key`; true = a listener halted default handling. */
  dispatchKeyHook(key: string): boolean
  /** Offer a key to the submit-queue nav handler; true = claimed. */
  tryQueueNav(key: string): boolean
  /** True while a modal overlay owns the input line. */
  isOverlayOwned(): boolean
  /** Invoke the Shift+Tab mode-cycle handler when wired (else no-op). */
  cycleForward(): void
  /** Invoke the Ctrl+Shift+Tab mode-cycle handler when wired (else no-op). */
  cycleBackward(): void
  /** Invoke the Alt+M interrupt-and-apply-mode handler when wired (else no-op). */
  modeInterrupt(): void
  /** Invoke the clear-mode handler (Backspace/Delete on an empty buffer) when wired. */
  modeClear(): void
  /**
   * Pull clipboard text for Ctrl+V via the wired handler. Returns `null`
   * when no handler is wired, the handler throws, or there is nothing to
   * paste - all of which mean "swallow the keystroke".
   */
  clipboardPasteText(): string | null
  /**
   * The paste hook chain (`paste/paste-hooks.ts`). The dispatcher runs it ONE
   * time for each paste, with the whole text.
   */
  pasteHooks(): PasteHookRegistry
  /**
   * Set (or clear with `null`) the "pasting N kB" status row of a paste in
   * progress. It must NOT paint: the dispatcher's coalesced paste paint
   * shows it.
   */
  setPasteStatus(line: string | null): void
  /** Wrap-aware cursor-up; true when the cursor moved. */
  moveUpVisual(): boolean
  /** Wrap-aware cursor-down; true when the cursor moved. */
  moveDownVisual(): boolean
  /** Toggle show-hidden-characters rendering (Ctrl+\). */
  toggleShowHidden(): void
  /** Submit the current buffer (controller emits `submit` + repaints). */
  submit(): void
  /** Repaint the live area after buffer mutations. */
  repaint(): void
  /**
   * True while the controller is started (accepting input). A coalesced
   * paste paint scheduled before `stop()` must not fire afterwards.
   */
  isStarted(): boolean
}

/** The default idle timeout of a bracketed paste with no end marker. */
export const PASTE_IDLE_TIMEOUT_MS = 3000

/** Options for {@link EditorKeyDispatcher}. */
export interface KeyDispatchOptions {
  /**
   * Bare-Esc disambiguation window in ms; see
   * `EditorControllerOptions.bareEscapeMs`.
   */
  bareEscapeMs: number
  /** Window after one confirmed Escape for `EscapeEscape` recognition. */
  doubleEscapeMs: number
  /**
   * Trailing-edge coalesce window for paste-burst paints; see
   * {@link EditorKeyDispatcher.pastePaintTimer}. `0` restores the legacy
   * synchronous one-paint-per-chunk behavior (tests).
   */
  pasteCoalesceMs?: number
  /**
   * Idle timeout of a bracketed paste, in ms (default
   * {@link PASTE_IDLE_TIMEOUT_MS}). When no byte comes for this time and the
   * end marker did not come, the paste goes in as literal text (no chain run)
   * with one `paste.unterminated` warning, so later typing is not hidden.
   */
  pasteIdleMs?: number
  /**
   * `setTimeout` injection for the bare-Esc / double-Esc / paste-coalesce
   * timers (fake-timer tests). The dispatcher round-trips the returned
   * handle through {@link clearTimeout}; it never inspects the handle's
   * runtime shape, so a fake clock is free to return any sentinel
   * (object, number, ...). Mirrors `LiveAreaSchedulerDeps.setTimeout`.
   * Defaults to the real `setTimeout`.
   */
  setTimeout?: (cb: () => void, ms: number) => unknown
  /** `clearTimeout` injection paired with {@link setTimeout}. */
  clearTimeout?: (handle: unknown) => void
}

/**
 * Byte-stream consumer for the editor controller. Feed it stdin chunks
 * via {@link onData}; it parses them (coalescing split escape sequences
 * across chunks) and drives the {@link KeyDispatchHost}.
 */
export class EditorKeyDispatcher {
  private pending = ""
  private bracketedPaste = false
  /** Opaque handle from {@link KeyDispatchOptions.setTimeout}. */
  private bareEscapeTimer: unknown = null
  /** Opaque handle from {@link KeyDispatchOptions.setTimeout}. */
  private doubleEscapeTimer: unknown = null
  /**
   * Trailing-edge paint coalesce for a bracketed-paste burst (stacked
   * paste-frames bug, Aug 21 2026). A large paste arrives as N stdin
   * chunks; before this timer each chunk ran insertPasted → repaint()
   * synchronously, painting one full live-area frame per chunk. Any
   * per-frame geometry deficit then stacked N ghost frames into
   * scrollback. Since the whole-paste assembly (paste plugin v3, D5) the
   * buffer changes only at the end marker; mid-burst chunks change only the
   * "pasting N kB" status row, and that paint goes through this trailing
   * timer (`pasteCoalesceMs` after the LAST chunk). The end marker paints
   * the whole paste at once. Mirrors the MA-481485 resize debounce.
   */
  /** Opaque handle from {@link KeyDispatchOptions.setTimeout}. */
  private pastePaintTimer: unknown = null
  /** True while a coalesced paste paint is pending. */
  private pastePaintPending = false
  private readonly pasteCoalesceMs: number
  private readonly bareEscapeMs: number
  private readonly doubleEscapeMs: number
  private readonly setT: (cb: () => void, ms: number) => unknown
  private readonly clearT: (handle: unknown) => void

  /** The async step (`defer` outcome) of a paste, for example a clipboard image read. */
  readonly asyncPaste: AsyncPasteRunner
  /** Collects one bracketed paste, so the paste chain runs once, at the end marker. */
  private readonly assembler: PasteAssembler
  /** True while the "pasting N kB" status row is set. */
  private pasteStatusShown = false
  /** The paste idle timer (see {@link KeyDispatchOptions.pasteIdleMs}). */
  private pasteIdleTimer: unknown = null
  private readonly pasteIdleMs: number
  /**
   * A partial `ESC[200~` at the end of a paste tail, held for the next read.
   * When the next read completes it, a new paste starts. Else it is dropped
   * (the tail is inert: an escape sequence there never runs as a key).
   */
  private startHold = ""
  /** True when the current key dismissed the armed quit modal. */
  private keyDismissedArmed = false

  constructor(
    private readonly host: KeyDispatchHost,
    opts: KeyDispatchOptions,
  ) {
    this.asyncPaste = new AsyncPasteRunner({
      isStarted: () => host.isStarted(),
      insertAndRepaint: (text) => {
        this.insertLiteral(text)
        host.repaint()
      },
    })
    this.assembler = new PasteAssembler({
      onCap: (cap) =>
        host
          .pasteHooks()
          .warn(
            "paste.too_large",
            `The paste is larger than ${Math.round(cap / 1048576)} MB; it goes in as plain text`,
            { capBytes: cap },
          ),
    })
    this.bareEscapeMs = opts.bareEscapeMs
    this.doubleEscapeMs = opts.doubleEscapeMs
    this.pasteCoalesceMs = opts.pasteCoalesceMs ?? 16
    this.pasteIdleMs = opts.pasteIdleMs ?? PASTE_IDLE_TIMEOUT_MS
    this.setT = opts.setTimeout ?? ((cb, ms) => setTimeout(cb, ms))
    // The default branch narrows `h` back to a real Timeout via the
    // host-typed clearTimeout. Tests inject their own pair so the shape
    // stays internally consistent (cast safely confined here).
    this.clearT =
      opts.clearTimeout ?? ((h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]))
  }

  /**
   * Coalesced paste paint: schedule ONE trailing repaint for the current
   * stdin chunk burst instead of painting synchronously per chunk.
   * Called by `consumePending` when a paste chunk changed the "pasting N
   * kB" status row. Fires at trailing edge (`pasteCoalesceMs` of silence).
   * The end marker cancels it and paints the whole paste at once.
   */
  private schedulePasteRepaint(): void {
    this.pastePaintPending = true
    if (this.pasteCoalesceMs <= 0) {
      // Legacy synchronous mode (tests): paint now.
      this.pastePaintPending = false
      if (this.pastePaintTimer !== null) {
        this.clearT(this.pastePaintTimer)
        this.pastePaintTimer = null
      }
      this.host.repaint()
      return
    }
    if (this.pastePaintTimer !== null) return
    this.pastePaintTimer = this.setT(() => {
      this.pastePaintTimer = null
      if (!this.pastePaintPending || !this.host.isStarted()) return
      this.pastePaintPending = false
      this.host.repaint()
    }, this.pasteCoalesceMs)
    ;(this.pastePaintTimer as { unref?: () => void }).unref?.()
  }

  /** Append a stdin chunk and consume as much of `pending` as possible. */
  onData(chunk: string | Buffer): void {
    let input = typeof chunk === "string" ? chunk : chunk.toString("utf8")
    if (this.startHold) {
      const s = this.startHold + input
      this.startHold = ""
      if (BRACKETED_PASTE_START.startsWith(s)) {
        this.startHold = s
        return
      }
      // A completed start marker starts the next paste; else the held bytes
      // were an inert tail sequence and are dropped.
      if (s.startsWith(BRACKETED_PASTE_START)) input = s
    }
    // Two literal Escapes are never a terminal control sequence. Confirm both
    // immediately, rather than treating the second byte as an unknown escape.
    if (input === "\x1b\x1b" && this.pending.length === 0) {
      this.confirmEscape()
      this.confirmEscape()
      return
    }
    if (this.bareEscapeTimer !== null && this.pending === "\x1b" && input === "\x1b") {
      this.cancelBareEscapeTimer()
      this.pending = ""
      this.confirmEscape()
      this.confirmEscape()
      return
    }
    if (this.doubleEscapeTimer !== null && !input.startsWith("\x1b")) {
      this.clearT(this.doubleEscapeTimer)
      this.doubleEscapeTimer = null
      this.dispatchSingleEscape()
    }
    this.cancelBareEscapeTimer()
    this.pending += input
    this.consumePending()
  }

  /**
   * Clear pending input, delayed Escape routes and the paste state. The
   * controller's `stop()` calls it, so a stopped editor does not resume
   * mid-paste and no pending paste paint or idle timer fires after teardown.
   */
  dispose(): void {
    this.modalCancelUntil = null
    this.asyncPaste.bumpEpoch() // drop an async paste still in flight
    this.cancelBareEscapeTimer()
    if (this.doubleEscapeTimer !== null) this.clearT(this.doubleEscapeTimer)
    this.doubleEscapeTimer = null
    this.pending = ""
    this.startHold = ""
    this.bracketedPaste = false
    this.assembler.abort()
    this.clearPasteIdleTimer()
    this.clearPasteStatus()
  }

  /** Enter bracketed-paste mode and start the idle timer. */
  private beginPaste(): void {
    this.bracketedPaste = true
    this.armPasteIdleTimer()
  }

  /** (Re)start the idle timer of the paste in progress. */
  private armPasteIdleTimer(): void {
    this.clearPasteIdleTimer()
    if (this.pasteIdleMs <= 0) return
    this.pasteIdleTimer = this.setT(() => {
      this.pasteIdleTimer = null
      this.firePasteIdle()
    }, this.pasteIdleMs)
    ;(this.pasteIdleTimer as { unref?: () => void }).unref?.()
  }

  private clearPasteIdleTimer(): void {
    if (this.pasteIdleTimer !== null) {
      this.clearT(this.pasteIdleTimer)
      this.pasteIdleTimer = null
    }
  }

  /**
   * The end marker did not come in time: finish the paste as LITERAL text (no
   * chain run, so the user sees what went in), clear the status row, and send
   * one `paste.unterminated` warning. The next bytes are keys again.
   */
  private firePasteIdle(): void {
    if (!this.bracketedPaste) return
    const bytes = this.assembler.bytes
    const text = this.assembler.abandon()
    this.bracketedPaste = false
    this.clearPasteStatus()
    this.host
      .pasteHooks()
      .warn("paste.unterminated", "The paste had no end marker; it went in as plain text", {
        bytes,
      })
    this.insertLiteral(text)
    if (this.host.isStarted()) this.host.repaint()
  }

  /** Clear the "pasting N kB" row and drop a pending coalesced paste paint. */
  private clearPasteStatus(): void {
    if (this.pasteStatusShown) this.host.setPasteStatus(null)
    this.pasteStatusShown = false
    this.cancelPendingPasteRepaint()
  }

  private cancelPendingPasteRepaint(): void {
    if (this.pastePaintTimer !== null) {
      this.clearT(this.pastePaintTimer)
      this.pastePaintTimer = null
    }
    this.pastePaintPending = false
  }

  private cancelBareEscapeTimer(): void {
    if (this.bareEscapeTimer !== null) {
      this.clearT(this.bareEscapeTimer)
      this.bareEscapeTimer = null
    }
  }

  /**
   * Called when the bare-Esc disambiguation timer fires without follow-up
   * bytes arriving. At this point `pending` may still contain the lone
   * `\x1b` (no other handler had a chance to consume it), so we drop it
   * here and route to the abort bus when a turn is in flight. When no
   * turn is in flight, bare Esc is a no-op (the user gets neither a
   * spurious `cancel` nor anything inserted into the buffer).
   */
  private fireBareEscape(): void {
    this.bareEscapeTimer = null
    if (this.pending === "\x1b") this.pending = ""
    this.confirmEscape()
  }

  // A modal can restore an unsent draft on Escape. A fast Enter meant for
  // that modal must not submit the restored draft. Only guard the next key.
  private modalCancelUntil: number | null = null

  private consumeModalEnter(enter: boolean): boolean {
    const until = this.modalCancelUntil
    this.modalCancelUntil = null
    return enter && until !== null && this.host.now() < until && !this.host.isOverlayOwned()
  }

  private confirmEscape(): void {
    this.modalCancelUntil = null
    if (this.host.isOverlayOwned()) {
      if (this.doubleEscapeTimer !== null) this.clearT(this.doubleEscapeTimer)
      this.doubleEscapeTimer = null
      this.dispatchSingleEscape()
      if (!this.host.isOverlayOwned()) {
        this.modalCancelUntil = this.host.now() + this.doubleEscapeMs
      }
      return
    }
    if (this.doubleEscapeTimer !== null) {
      this.clearT(this.doubleEscapeTimer)
      this.doubleEscapeTimer = null
      if (this.host.captureStack.dispatch("EscapeEscape")) return
      if (this.host.dispatchKeyHook("EscapeEscape")) return
      this.dispatchSingleEscape()
      return
    }
    if (this.doubleEscapeMs <= 0) {
      this.dispatchSingleEscape()
      return
    }
    this.doubleEscapeTimer = this.setT(() => {
      this.doubleEscapeTimer = null
      this.dispatchSingleEscape()
    }, this.doubleEscapeMs)
    ;(this.doubleEscapeTimer as { unref?: () => void }).unref?.()
  }

  private dispatchSingleEscape(): void {
    this.bareEscapeTimer = null
    if (this.pending === "\x1b") {
      this.pending = ""
    }
    // Two-layer dispatch for ESC. Top to bottom:
    //
    //   1. InputCaptureStack (LIFO, transient): the host countdown,
    //      confirm modals, anything that wants strict "most recently
    //      opened, first to close" precedence.
    //   2. editor.key hook chain (priority, durable): plugins like
    //      slash-menu / autocomplete.
    //   3. abort-quit FSM (fallback): the only place that aborts the
    //      turn.
    //
    // If anyone in (1) or (2) claims, the FSM never sees this ESC.
    // The user's NEXT ESC pops the next layer (or aborts if the stack
    // and chain are both empty). N overlays → N ESCs to peel them
    // off, then one more to abort. Predictable LIFO.
    //
    // "Always a way out" is preserved by the rapid double-Ctrl+C
    // escape hatch (`EscapeHatch`, spec rule 5) — it bypasses both
    // (1), (2), AND the FSM, so a wedged capture can never trap the
    // user. See #abort-quit-ux-spec and the InputCaptureStack
    // module docstring.
    if (this.host.captureStack.dispatch("Escape")) return
    if (this.host.dispatchKeyHook("Escape") || this.host.isOverlayOwned()) return
    // Submit-queue nav: Esc closes the dequeue overlay (queue left
    // intact) and must NOT abort the turn. Only claims when the overlay
    // is open; otherwise falls through to the abort-quit FSM below so a
    // plain Esc still aborts an in-flight turn (which itself dequeues
    // everything back to the prompt — see runReplLiveArea's abort path).
    if (this.host.tryQueueNav("Escape")) {
      return
    }
    // Esc breaks the escape-hatch run too - otherwise (Ctrl+C, Esc,
    // Ctrl+C) would force-quit even though the user said "cancel that".
    this.host.escapeHatch.reset()
    // Feed the FSM. In `working` state this emits `abort-turn` (no arm).
    // In `armed` state this emits `hide-armed` (Esc cancels the modal).
    // In `idle` state this is a no-op.
    this.host.feedFsm({ kind: "esc", at: this.host.now() })
  }

  private consumePending(): void {
    const { host } = this
    const buf = host.buf
    let dirty = false
    // True when `dirty` was set by a mid-burst bracketed-paste chunk
    // (no terminator consumed yet). Those repaints go through the
    // trailing coalesce instead of painting synchronously per chunk.
    let pasteDirty = false
    /** True when a paste ended in this read: paint now, even if a next paste started. */
    let pasteEnded = false
    while (this.pending.length > 0) {
      if (this.bracketedPaste) {
        // A bracketed paste while the quit-confirm modal is open means
        // the user is back to editing - dismiss.
        if (host.fsmKind() === "armed") {
          host.feedFsm({ kind: "printable", at: host.now() })
        }
        const r = this.consumeBracketedPaste()
        if (r === "ended") {
          dirty = true
          pasteEnded = true
        } else if (r === "status") {
          // A paste in progress (no end marker yet) only changed the status
          // row: burst-coalesce it. At the end marker, paint now.
          dirty = true
          pasteDirty = true
        }
        continue
      }

      // FSM dismiss on engagement: while armed, ANY input other than
      // Ctrl+C (which would quit) or a bare Esc byte (which will route
      // through the bareEscape path → FSM esc → also hides) means the
      // user is back to typing/navigating. Dismiss the modal immediately
      // so the next keystroke feels live. Safe to call when not armed
      // (FSM transition is a no-op).
      const lead = this.pending[0]
      const isCtrlC_bare = lead === "\x03"
      const isBareEsc = lead === "\x1b" && this.pending.length === 1
      // Lookahead for CSI-encoded Ctrl+C (kitty CSI-u `\x1b[99;5u` or xterm
      // modifyOtherKeys `\x1b[27;5;99~`). Without this, the escape-hatch
      // reset below would zero the timestamp BEFORE parseModifiedKeySequence
      // gets a chance to observe - breaking rapid-double-Ctrl+C across
      // mixed encodings (e.g. \x03 then \x1b[99;5u within 500ms).
      const isCtrlC_csi = this.pendingHeadIsCsiCtrlC()
      const isCtrlC = isCtrlC_bare || isCtrlC_csi
      // Same lookahead for CSI-encoded ESC (kitty `\x1b[27u` or xterm
      // `\x1b[27;1;27~`). Treated as bare Esc for the armed-dismiss
      // gate below: Esc dismisses via the FSM esc transition, not via
      // the "printable" path.
      const isCsiEsc = this.pendingHeadIsCsiEsc()
      this.keyDismissedArmed = false
      if (host.fsmKind() === "armed" && !isCtrlC && !isBareEsc && !isCsiEsc) {
        host.feedFsm({ kind: "printable", at: host.now() })
        this.keyDismissedArmed = true
      }

      // Reset the escape-hatch run on any non-Ctrl+C keystroke. Two
      // Ctrl+Cs with non-Ctrl+C input between them are NOT a "rapid
      // double" anymore, even if they land within 500ms. The CSI
      // lookahead above ensures kitty/xterm-encoded Ctrl+C preserves
      // the timestamp.
      if (!isCtrlC) host.escapeHatch.reset()

      if (this.pending.startsWith("\x1b")) {
        // Lone Esc byte: arm the disambiguation timer and stop processing.
        // If more bytes show up before the timer fires, `onData` cancels
        // it and re-enters this loop with the full sequence available.
        if (this.pending.length === 1) {
          if (this.bareEscapeTimer === null) {
            this.bareEscapeTimer = this.setT(() => {
              this.fireBareEscape()
            }, this.bareEscapeMs)
            // Keep the timer from holding the event loop alive after
            // process exit on Bun/Node.
            ;(this.bareEscapeTimer as { unref?: () => void }).unref?.()
          }
          if (dirty) host.repaint()
          return
        }
        // In a modal, prefer cancellation over Alt+Enter. A second ESC
        // can also start a complete CSI key in the same read.
        if (host.isOverlayOwned() && /^[\x1b][\x1b\r\n]/.test(this.pending)) {
          this.pending = this.pending.slice(1)
          this.confirmEscape()
          continue
        }
        const handled = this.consumeEscape()
        if (handled === "wait") return
        if (handled === "submit") {
          host.submit()
          return // submit() repaints; stop processing here
        }
        // CSI-encoded Ctrl+C / ESC route through the FSM inside
        // parseModifiedKeySequence (May 2026 - fixes Bug A + Bug B per
        // `src/abort-quit-keystroke.test.ts`). If those transitions land
        // us in `quitting`, bail out before processing more pending bytes
        // - mirrors the bare-\x03 handler at the bottom of this loop.
        if (host.fsmKind() === "quitting") return
        if (handled === "changed") dirty = true
        continue
      }

      const codePoint = this.pending.codePointAt(0)
      if (codePoint === undefined) return
      const char = String.fromCodePoint(codePoint)
      this.pending = this.pending.slice(char.length)
      const enter = char === "\r" || (char === "\n" && this.pending.startsWith("\r"))
      if (this.consumeModalEnter(enter)) {
        const other = char === "\r" ? "\n" : "\r"
        if (this.pending.startsWith(other)) this.pending = this.pending.slice(1)
        continue
      }

      // Modal-owned routing: while a command overlay owns the input line,
      // printable characters and Backspace must NOT mutate the (hidden)
      // prompt buffer. Dispatch them through the `editor.key` hook so the
      // overlay drives its own internal draft. Printables arrive as their
      // single-char `key`; Backspace as `"Backspace"`. Enter / Escape / Tab
      // / arrows are intentionally left to fall through to their existing
      // handlers below, which already route through `dispatchKeyHook`.
      if (host.isOverlayOwned()) {
        if (char === "\x7f" || char === "\x08") {
          host.dispatchKeyHook("Backspace")
          continue
        }
        if (isPrintableChar(char)) {
          // Greedy run so a paste burst is one dispatch per char (cheap; the
          // overlay's draft append is O(1)). Each char is its own key event.
          host.dispatchKeyHook(char)
          while (this.pending.length > 0 && !this.pending.startsWith("\x1b")) {
            const cp = this.pending.codePointAt(0)
            if (cp === undefined) break
            const ch = String.fromCodePoint(cp)
            if (!isPrintableChar(ch)) break
            this.pending = this.pending.slice(ch.length)
            host.dispatchKeyHook(ch)
          }
          continue
        }
        // Other control bytes (Ctrl+A/E/K/U/W, etc.) are swallowed while a
        // modal overlay is up so they can't edit the hidden prompt buffer.
        if (char !== "\r" && char !== "\n" && char !== "\x03" && !char.startsWith("\x1b")) {
          continue
        }
      }

      if (char === "\r" || char === "\n") {
        // Submit-queue nav: Enter confirms the highlighted selection
        // (dequeue → input) when the overlay is open. Claims before any
        // CRLF coalescing / submit so a bare Enter inside the overlay
        // never falls through to `submit()`.
        if (!host.isOverlayOwned() && host.tryQueueNav("Enter")) {
          // Eat a coalesced CR/LF partner if present so it doesn't
          // re-enter the loop as a second keystroke.
          const other = char === "\r" ? "\n" : "\r"
          if (this.pending.startsWith(other)) this.pending = this.pending.slice(other.length)
          dirty = true
          continue
        }
        // Coalesce CRLF / LFCR. Track whether we ate the partner byte -
        // a coalesced CRLF is unambiguously "plain Enter" regardless of
        // which half arrived first; a *bare* LF (no CR partner) is what
        // terminals send for Ctrl+J and for Shift+Enter when the user
        // has configured the terminal to send LF for Shift+Return
        // (e.g. iTerm2 → Profiles → Keys → Key Mappings: Shift+Return →
        // Send Hex Codes 0x0a). Treat bare LF as "newline insertion"
        // so Shift+Enter works alongside Alt/Option+Enter.
        const other = char === "\r" ? "\n" : "\r"
        const coalesced = this.pending.startsWith(other)
        if (coalesced) {
          this.pending = this.pending.slice(other.length)
        }
        // Bare LF without a CR partner → Shift+Enter / Ctrl+J → newline.
        // Check this BEFORE the isBlank() no-op so that Shift+Enter on
        // an empty buffer inserts a newline (matching Alt/Option+Enter,
        // which goes through the escape parser and bypasses isBlank()).
        // Without this ordering the two newline-insert keys disagree on
        // empty buffers: Alt+Enter expands to two blank lines, but bare
        // LF would be eaten by the no-op below.
        if (char === "\n" && !coalesced) {
          buf.newline()
          dirty = true
          continue
        }
        if (buf.isBlank()) {
          // Even on a blank buffer, an overlay (ask-user modal / slash-menu)
          // gets first crack at Enter — otherwise a confirm-modal can't be
          // confirmed on an empty prompt (the keystroke would be eaten by the
          // blank no-op below before reaching the hook chain at submit-time).
          if (host.dispatchKeyHook("Enter")) {
            continue
          }
          buf.clear()
          dirty = true
          continue
        }
        // Pasted multiline arriving without bracketed-paste markers shows
        // up here as `\r` followed by more printable bytes; treat as a
        // newline insertion. A trailing escape sequence (e.g. arrow key
        // coalesced into the same chunk) means the Enter is real.
        if (this.pending.length > 0 && !this.pending.startsWith("\x1b")) {
          buf.newline()
          dirty = true
          continue
        }
        // Plugins (slash-menu, etc.) can intercept Enter on a non-empty
        // buffer to swallow the submit (e.g. "execute the selected menu
        // item instead"). When halted, the listener typically also
        // sets `result.buffer = ""` to clear the prompt afterwards.
        if (host.dispatchKeyHook("Enter")) {
          continue
        }
        host.submit()
        return
      }
      if (char === "\x03") {
        // Ctrl+C is owned by the abort-quit FSM (May 2026 - see
        // `src/abort-quit-fsm.ts` and project memory #abort-quit-ux-spec).
        //
        // BEFORE we feed the FSM, observe the escape-hatch: two Ctrl+Cs
        // within 500ms force-quit regardless of FSM state. This is the
        // hard guarantee the user demanded - if the FSM somehow wedges,
        // the second rapid Ctrl+C still leaves.
        const now = host.now()
        if (host.escapeHatch.observe(now) === "force-quit") {
          host.forceQuitEscapeHatch()
          return
        }
        // Normal path: feed the FSM, let `applyEffects` do the IO.
        host.feedFsm({ kind: "ctrl-c", at: now })
        if (host.fsmKind() === "quitting") return
        continue
      }
      if (char === "\x04") {
        if (buf.deleteForward()) dirty = true
        continue
      }
      if (char === "\x7f") {
        if (this.deleteKey(() => buf.deleteBackward(), "Backspace")) dirty = true
        continue
      }
      if (char === "\x01") {
        if (buf.moveLineStart()) dirty = true
        continue
      }
      if (char === "\x05") {
        if (buf.moveLineEnd()) dirty = true
        continue
      }
      if (char === "\x0b") {
        if (buf.killToLineEnd()) dirty = true
        continue
      }
      if (char === "\x15") {
        if (buf.killToLineStart()) dirty = true
        continue
      }
      if (char === "\x17") {
        if (buf.deleteWordBackward()) dirty = true
        continue
      }
      if (char === "\x12") {
        // Ctrl+R — reverse history search (history plugin). When no
        // listener consumes it, swallow silently rather than inserting
        // a control byte; readline-style "Ctrl+R but no history" is
        // a no-op everywhere we've ever seen.
        if (host.dispatchKeyHook("Ctrl+R")) dirty = true
        continue
      }
      if (char === "\x16") {
        // Ctrl+V — explicit clipboard paste. Cmd+V is intercepted by the
        // terminal/OS and may never reach us (and when it does it arrives as
        // a bracketed paste, handled elsewhere); Ctrl+V is the in-process
        // shortcut. See `clipboardPaste` for the order. With nothing to
        // paste, swallow silently rather than inserting a raw `\x16` byte.
        if (this.clipboardPaste()) dirty = true
        continue
      }
      if (char === "\x1c") {
        // Ctrl+\ - toggle show-hidden debug rendering
        host.toggleShowHidden()
        dirty = true
        continue
      }
      if (char === "\t") {
        // Plugins (notably the slash-menu overlay) can intercept Tab.
        // When halted, the listener has either consumed the key (e.g.
        // tab-complete inside an overlay) or replaced the buffer; the
        // default literal-tab insertion is suppressed.
        if (host.dispatchKeyHook("Tab")) {
          dirty = true
          continue
        }
        buf.insert(char)
        dirty = true
        continue
      }
      if (isPrintableChar(char)) {
        // Submit-queue nav: while the overlay is open, single printables
        // are commands (`d` dequeue, `x` remove, `k` dequeue all) and
        // every other printable is swallowed to keep the overlay modal.
        // When the overlay is closed the handler returns false instantly
        // and we fall through to the normal greedy-insert path. Checked
        // per printable RUN (not per char), so normal typing pays at
        // most one cheap handler call per burst.
        if (host.tryQueueNav(char)) {
          dirty = true
          continue
        }
        // A typed slash-menu trigger must be observable after insertion.
        // Pasted input takes insertPasted(), so it deliberately never enters
        // this key-hook path or causes autocomplete flicker.
        let run = char
        while (this.pending.length > 0 && !this.pending.startsWith("\x1b")) {
          const cp = this.pending.codePointAt(0)
          if (cp === undefined) break
          const ch = String.fromCodePoint(cp)
          if (!isPrintableChar(ch)) break
          run += ch
          this.pending = this.pending.slice(ch.length)
        }
        if (run.includes("/") || run.includes("$")) {
          for (const ch of run) {
            buf.insert(ch)
            if (ch === "/" || ch === "$") host.dispatchKeyHook(ch)
          }
        } else {
          buf.insert(run)
        }
        dirty = true
        continue
      }
    }
    if (pasteDirty && !pasteEnded) {
      // Mid-burst paste chunk: schedule ONE trailing paint for the whole
      // burst instead of one full live-area repaint per stdin chunk.
      this.schedulePasteRepaint()
      return
    }
    if (dirty) host.repaint()
  }

  /**
   * Lookahead: is `this.pending` currently headed by a complete CSI sequence
   * that parses to Ctrl+C (kitty CSI-u `\x1b[99;5u` or xterm modifyOtherKeys
   * `\x1b[27;5;99~`)?
   *
   * Used by `consumePending` to decide whether to reset the escape-hatch
   * BEFORE the CSI sequence is parsed. Without this, mixed-encoding
   * rapid-double-Ctrl+C (`\x03` → `\x1b[99;5u` within 500ms) would lose its
   * timestamp and the escape-hatch backstop would silently fail. See
   * `src/abort-quit-keystroke.test.ts` "armed state transitions" for the
   * cross-encoding regression guard.
   *
   * Returns false on incomplete sequences (the next read will retry).
   */
  private pendingHeadIsCsiCtrlC(): boolean {
    if (!this.pending.startsWith("\x1b[")) return false
    const end = findCsiEnd(this.pending)
    if (end === null) return false
    const seq = this.pending.slice(0, end + 1)
    const key = parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
    if (!key) return false
    // Code 99 = 'c'; modifier bit 2 = ctrl per kitty/xterm.
    return key.code === 99 && hasModifier(key.modifiers, 2)
  }

  /**
   * Lookahead: is `this.pending` currently headed by a complete CSI sequence
   * that parses to plain ESC (kitty `\x1b[27u` or xterm `\x1b[27;1;27~`)?
   *
   * Used by `consumePending`'s armed-dismiss gate to treat CSI-encoded ESC
   * the same as a bare `\x1b` byte (route via FSM `esc`, not via FSM
   * `printable`). Without this, kitty ESC while armed would dismiss as a
   * printable key - semantically incorrect even though end-state happens
   * to match.
   */
  private pendingHeadIsCsiEsc(): boolean {
    if (!this.pending.startsWith("\x1b[")) return false
    const end = findCsiEnd(this.pending)
    if (end === null) return false
    const seq = this.pending.slice(0, end + 1)
    const key = parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
    if (!key) return false
    return key.code === 27 && key.modifiers <= 1
  }

  private consumeEscape(): "wait" | "ignore" | "changed" | "submit" {
    const { host } = this
    const buf = host.buf
    const input = this.pending
    if (input.length === 1) return "wait"
    if (input[1] !== "[") this.modalCancelUntil = null

    if (input[1] === "[") {
      const end = findCsiEnd(input)
      if (end === null) return "wait"
      const seq = input.slice(0, end + 1)
      this.pending = input.slice(end + 1)
      const modKey = this.parseModifiedKeySequence(seq)
      if (modKey) return modKey
      this.modalCancelUntil = null
      if (seq === BRACKETED_PASTE_START) {
        this.beginPaste()
        return "ignore"
      }
      // Legacy shift+tab (back-tab). Most terminals emit ESC[Z for it.
      // Cycle modes when a handler is wired; otherwise drop it (don't
      // insert a literal tab - the user's intent was clearly Shift+Tab).
      if (seq === "\x1b[Z") {
        host.cycleForward()
        return "ignore"
      }
      // A modal hides the draft. Its empty buffer must not trigger dequeue.
      if (host.isOverlayOwned() && /^\x1b\[(?:1;1(?::1)?)?[AB]$/.test(seq)) {
        host.dispatchKeyHook(seq.endsWith("A") ? "ArrowUp" : "ArrowDown")
        return "changed"
      }
      switch (seq) {
        case "\x1b[3~":
          return this.deleteKey(() => buf.deleteForward(), "Delete") ? "changed" : "ignore"
        case "\x1b[D":
          // Overlays (ask-user modal) capture ←/→ for option navigation; only
          // move the buffer cursor when no listener claims the key.
          if (host.dispatchKeyHook("ArrowLeft")) return "changed"
          return buf.moveLeft() ? "changed" : "ignore"
        case "\x1b[C":
          if (host.dispatchKeyHook("ArrowRight")) return "changed"
          return buf.moveRight() ? "changed" : "ignore"
        case "\x1b[A":
          // Submit-queue nav gets first crack at ↑ (open the dequeue
          // overlay / single-item dequeue / move selection up). It only
          // claims when a turn has a queue and the cursor is at the top
          // of an empty prompt; otherwise it passes through.
          if (host.tryQueueNav("ArrowUp")) return "changed"
          // Plugins (notably `history`) can intercept ↑. The hook may
          // halt + replace the buffer; otherwise we fall through to the
          // wrap-aware in-buffer cursor-up.
          if (host.dispatchKeyHook("ArrowUp")) return "changed"
          return host.moveUpVisual() ? "changed" : "ignore"
        case "\x1b[B":
          if (host.tryQueueNav("ArrowDown")) return "changed"
          if (host.dispatchKeyHook("ArrowDown")) return "changed"
          return host.moveDownVisual() ? "changed" : "ignore"
        case "\x1b[1;3D":
          return buf.moveWordLeft() ? "changed" : "ignore"
        case "\x1b[1;3C":
          return buf.moveWordRight() ? "changed" : "ignore"
        case "\x1b[H":
        case "\x1b[1~":
          return buf.moveLineStart() ? "changed" : "ignore"
        case "\x1b[F":
        case "\x1b[4~":
          return buf.moveLineEnd() ? "changed" : "ignore"
        default:
          return "ignore"
      }
    }

    if (input[1] === "O") {
      if (input.length < 3) return "wait"
      const seq = input.slice(0, 3)
      this.pending = input.slice(3)
      switch (seq) {
        case "\x1bOH":
          return buf.moveLineStart() ? "changed" : "ignore"
        case "\x1bOF":
          return buf.moveLineEnd() ? "changed" : "ignore"
        default:
          return "ignore"
      }
    }

    const seq = input.slice(0, 2)
    this.pending = input.slice(2)
    switch (seq) {
      case "\x1b\r":
      case "\x1b\n":
        // Alt+Enter: give the plugin hook chain first crack, mirroring the
        // bare-Enter path where a listener can claim the key before submit.
        // With no overlay open no listener halts, so the newline below runs
        // and the existing behavior is byte-identical.
        if (host.dispatchKeyHook("Alt+Enter")) return "changed"
        buf.newline()
        return "changed"
      case "\x1bb":
        return buf.moveWordLeft() ? "changed" : "ignore"
      case "\x1bf":
        return buf.moveWordRight() ? "changed" : "ignore"
      // Alt+M / Option+M : interrupt-and-apply-mode. Cross-terminal
      // portable (CTRL+M is byte-identical to Enter, so we use the
      // meta-prefix path instead). The handler is opt-in via
      // `setModeInterruptHandler`; when unset we drop the bytes
      // silently so a stray Alt+M doesn't insert a literal `m`.
      case "\x1bm":
        host.modeInterrupt()
        return "ignore"
      default:
        return "ignore"
    }
  }

  private parseModifiedKeySequence(seq: string): "ignore" | "changed" | "submit" | null {
    const { host } = this
    const buf = host.buf
    const key = parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
    if (!key) return null
    if (key.eventType !== 1) return "ignore"

    const { code, modifiers, text } = key
    const shift = hasModifier(modifiers, 0)
    const alt = hasModifier(modifiers, 1)
    const ctrl = hasModifier(modifiers, 2)

    // ── Submit-queue nav (CSI-u / xterm encodings) ──────────────────────
    // iTerm kitty proto (the agent's default) ships Esc / Enter / plain
    // letters as CSI-u sequences, so mirror the bare-byte queue-nav
    // hooks here. Only unmodified keys are eligible (Ctrl+C / Alt+… are
    // never queue-nav commands). When the overlay is closed every call
    // returns false and falls through to the normal handling below.
    if (this.consumeModalEnter((code === 10 || code === 13) && !shift && !alt && !ctrl)) {
      return "ignore"
    }
    if (host.isOverlayOwned()) {
      if (modifiers === 1 && (code === 57352 || code === 57353)) {
        host.dispatchKeyHook(code === 57352 ? "ArrowUp" : "ArrowDown")
        return "changed"
      }
    } else if (!alt && !ctrl) {
      let navKey: string | null = null
      if (code === 27) navKey = "Escape"
      else if (code === 10 || code === 13) navKey = "Enter"
      // Associated text (kitty flag 16) is the typed character(s) for
      // this key event; for the nav commands (d/x/k) it's a single char.
      // The handler only matches exact command keys, so passing the raw
      // text is safe even in the (rare) multi-codepoint case.
      else if (text !== null) navKey = text
      else if (isTypableKeyCode(code)) navKey = String.fromCodePoint(code)
      if (navKey !== null && host.tryQueueNav(navKey)) {
        // Esc consumed → "ignore" (no buffer churn); everything else may
        // have replaced the buffer, so report "changed" for a repaint.
        return navKey === "Escape" ? "ignore" : "changed"
      }
    }

    // ── Abort-quit FSM routing (May 2026, fixes Bug A + Bug B) ───────────
    // iTerm 3.5+ with kitty proto, and xterm with modifyOtherKeys=2, send
    // ESC and Ctrl+C through CSI sequences instead of bare bytes. They MUST
    // route through the abort-quit FSM identically to the bare paths,
    // otherwise:
    //   - Kitty Ctrl+C (\x1b[99;5u) silently quits the agent without a
    //     goodbye banner because the legacy `case 99` branch returned
    //     "cancel" → bare `emit("cancel")` in consumePending → REPL's
    //     `on("cancel")` set `cancelled = true` and exited.
    //   - Kitty ESC (\x1b[27u) silently no-ops because code=27 is not
    //     printable and fell through to "ignore".
    // Regression guards live in `src/abort-quit-keystroke.test.ts`.
    //
    // Ctrl+C - observe the escape-hatch BEFORE feeding the FSM so two
    // rapid Ctrl+Cs across encodings (\x03 then \x1b[99;5u within 500ms)
    // still force-quit per spec rule 5.
    if (code === 99 && ctrl && !alt) {
      const now = host.now()
      if (host.escapeHatch.observe(now) === "force-quit") {
        host.forceQuitEscapeHatch()
        return "ignore"
      }
      host.feedFsm({ kind: "ctrl-c", at: now })
      return "ignore"
    }

    // ESC - mirror `fireBareEscape`'s two-layer dispatch across ALL
    // encodings (bare \x1b, kitty \x1b[27u, xterm modifyOtherKeys
    // \x1b[27;1;27~). The InputCaptureStack and editor.key hook chain
    // get first crack BEFORE the FSM so overlay precedence is the
    // same regardless of how the terminal encodes the byte. Without
    // this dispatch the overlay-claim path was encoding-dependent.
    // The `escapeHatch.reset()` ran in consumePending (lead byte is
    // `\x1b`), matching `fireBareEscape`'s own reset so the "Esc
    // breaks the Ctrl+C run" invariant holds across encodings.
    if (code === 27 && !shift && !alt && !ctrl) {
      this.confirmEscape()
      return "ignore"
    }

    if ((code === 10 || code === 13) && !ctrl) {
      if (shift || alt) {
        // Plugins (the prompts menu) can intercept Alt+Enter while their
        // overlay is open, to insert an item's body instead of a newline.
        // Shift+Enter is NOT hook-dispatched: it is always a newline.
        // When no listener claims it, the newline below runs unchanged.
        if (alt && !shift && host.dispatchKeyHook("Alt+Enter")) {
          return "changed"
        }
        buf.newline()
        return "changed"
      }
      // bare Enter via kitty. Same hook order as the byte path: an overlay
      // (slash menu, prompts, mentions, ask-user) gets first crack at Enter.
      if (host.dispatchKeyHook("Enter")) return "changed"
      if (buf.isBlank()) {
        buf.clear()
        return "changed"
      }
      return "submit"
    }

    if (code === 127 && !shift && !alt && !ctrl) {
      return this.deleteKey(() => buf.deleteBackward(), "Backspace") ? "changed" : "ignore"
    }

    if (code === 9 && !shift && !alt && !ctrl) {
      // Same as the byte path: overlays complete on Tab (kitty `\x1b[9u`).
      if (host.dispatchKeyHook("Tab")) return "changed"
      buf.insert("\t")
      return "changed"
    }

    // Shift+Tab and Ctrl+Shift+Tab: cycle modes. Without a handler wired,
    // we still swallow the keystroke so it doesn't fall through to a
    // printable insertion.
    if (code === 9 && shift && !alt) {
      if (ctrl) {
        host.cycleBackward()
      } else {
        host.cycleForward()
      }
      return "ignore"
    }

    if (alt) {
      if (code === 98) return buf.moveWordLeft() ? "changed" : "ignore"
      if (code === 102) return buf.moveWordRight() ? "changed" : "ignore"
      // Alt+M / Option+M via CSI-u (kitty `\x1b[109;3u`) or xterm
      // modifyOtherKeys=2 (`\x1b[27;3;109~`). Mirrors the bare
      // `\x1bm` branch in `consumeEscape` so the interrupt-and-apply-
      // mode shortcut works regardless of how the terminal encodes
      // meta keys :
      //
      //   - iTerm 3.5+ with kitty proto enabled (the agent's default
      //     after sending `\x1b[>1u` at startup) ships modified
      //     keys as CSI-u. Option+m arrives here as code=109, alt=true.
      //   - iTerm with kitty disabled AND "Option as Meta" enabled
      //     ships `\x1bm` (the legacy meta-prefix path, handled in
      //     `consumeEscape`).
      //   - iTerm with kitty disabled AND Option set to "Normal" ships
      //     the macOS-native `µ` (UTF-8 `\xc2\xb5`). That falls into
      //     the printable-text branch and inserts the character; the
      //     fix on the user side is to enable either kitty proto or
      //     "Option as Meta". Documented in the agent README.
      //
      // Match both lowercase `m` (109) and uppercase `M` (77, via
      // Shift+Alt+m) so the shortcut is forgiving of the shift state.
      // The handler is opt-in via `setModeInterruptHandler`; when
      // unset we still consume the keystroke (return "ignore") so it
      // doesn't fall through to the `text && !ctrl` branch below and
      // insert a literal `m`.
      if (code === 109 || code === 77) {
        host.modeInterrupt()
        return "ignore"
      }
    }

    if (ctrl) {
      switch (code) {
        case 92: // \ - Ctrl+\ toggles show-hidden debug rendering
          host.toggleShowHidden()
          return "changed"
        case 97:
          return buf.moveLineStart() ? "changed" : "ignore"
        // case 99 (Ctrl+C) handled at the top of this method via the
        // abort-quit FSM routing block - never reaches this switch.
        case 100:
          return buf.deleteForward() ? "changed" : "ignore"
        case 101:
          return buf.moveLineEnd() ? "changed" : "ignore"
        case 107:
          return buf.killToLineEnd() ? "changed" : "ignore"
        case 117:
          return buf.killToLineStart() ? "changed" : "ignore"
        case 119:
          return buf.deleteWordBackward() ? "changed" : "ignore"
      }
    }

    if (text && !ctrl) return this.insertTyped(text)

    if (!shift && !alt && !ctrl && isTypableKeyCode(code)) {
      return this.insertTyped(String.fromCodePoint(code))
    }

    return "ignore"
  }

  /**
   * Run one Backspace/Delete. Returns true when the buffer can have changed
   * (the key removed text, or a queue-nav or `editor.key` handler claimed it
   * and possibly replaced the buffer), so the caller repaints. When the
   * buffer was blank BEFORE the key, the key clears the active mode: the
   * first press after the last char is gone ("empty + 1") clears it, with no
   * time window. It does not clear when an overlay owns input, when the key
   * dismissed the armed quit modal, when the submit-queue nav overlay claims
   * the key, or when an `editor.key` listener halts it (the ask-user modal
   * halts every key).
   */
  private deleteKey(del: () => boolean, key: "Backspace" | "Delete"): boolean {
    const { host } = this
    const wasBlank = host.buf.isBlank()
    if (del()) return true
    if (!wasBlank || host.isOverlayOwned() || this.keyDismissedArmed) return false
    if (host.tryQueueNav(key) || host.dispatchKeyHook(key)) return true
    host.modeClear()
    return false
  }

  /**
   * Insert text typed as a CSI-u key. Mirrors the byte path: while a modal
   * overlay owns the input line, each char goes to the `editor.key` hook and
   * the hidden buffer stays as is. Else the text is inserted, and each `/` or
   * `$` is dispatched after its insert so the slash menu can open.
   */
  private insertTyped(text: string): "changed" {
    const { host } = this
    if (host.isOverlayOwned()) {
      for (const ch of text) host.dispatchKeyHook(ch)
      return "changed"
    }
    if (!text.includes("/") && !text.includes("$")) {
      host.buf.insert(text)
      return "changed"
    }
    for (const ch of text) {
      host.buf.insert(ch)
      if (ch === "/" || ch === "$") host.dispatchKeyHook(ch)
    }
    return "changed"
  }

  /**
   * Feed the pending bytes of a bracketed paste to the assembler. The paste
   * chain runs ONE time, at the end marker, with the whole text (D5).
   *
   * After the end marker, the rest of the same read is split at each
   * `ESC[200~`: the part before it is the inert tail (see
   * {@link insertPasteTail}), and the part after it is a NEW paste, which
   * goes back to `pending` so the loop in `consumePending` gives it to the
   * assembler. One read can hold N pastes. Returns "status" when only the
   * "pasting N kB" row (or an over-cap spill) changed, "ended" when a paste
   * ended and the buffer or the row changed, else "none".
   */
  private consumeBracketedPaste(): "status" | "ended" | "none" {
    const { done, rest, spill } = this.assembler.push(this.pending)
    this.pending = ""
    // Over the size cap: the text goes in now as literal text (never dropped).
    let changed = spill.length > 0 && this.insertLiteral(spill)
    if (!done) {
      this.armPasteIdleTimer()
      if (this.assembler.bytes === 0) return changed ? "status" : "none"
      // Count bytes only, never scan the text (S-2).
      const kb = Math.max(1, Math.round(this.assembler.bytes / 1000))
      this.host.setPasteStatus(`pasting ${kb} kB`)
      this.pasteStatusShown = true
      return "status"
    }
    this.bracketedPaste = false
    this.clearPasteIdleTimer()
    const overflowed = this.assembler.overflowed
    const text = this.assembler.finish()
    // The end paint (consumePending) clears the status row and shows the
    // whole paste in one frame.
    if (this.pasteStatusShown) changed = true
    this.clearPasteStatus()
    if (overflowed) changed = this.insertLiteral(text) || changed
    else changed = this.insertPasted(text, "bracketed") || changed
    const next = rest.indexOf(BRACKETED_PASTE_START)
    if (next === -1) {
      // A start marker split across reads: hold its first bytes (onData).
      const keep = trailingPrefixLength(rest, BRACKETED_PASTE_START)
      this.startHold = rest.slice(rest.length - keep)
      changed = this.insertPasteTail(rest.slice(0, rest.length - keep)) || changed
    } else {
      changed = this.insertPasteTail(rest.slice(0, next)) || changed
      this.beginPaste()
      this.pending = rest.slice(next + BRACKETED_PASTE_START.length)
    }
    return changed ? "ended" : "none"
  }

  /**
   * The tail rule (plan D11.1): the text after an end marker, in the same
   * read, is INERT literal text, never keys. A clipboard that holds a fake end
   * marker and a CR must not submit. Whole ESC sequences (CSI, SS3, OSC/DCS
   * strings, ESC + one char) are dropped, C0 controls other than LF and TAB
   * are dropped, and a CR or CRLF becomes one newline. The next read is keys.
   */
  private insertPasteTail(tail: string): boolean {
    if (tail.length === 0) return false
    return this.insertLiteral(stripEscapeSequences(tail))
  }

  /**
   * Run the paste chain on one whole paste. An `insert` replaces the text. A
   * `defer` (J2) runs on the async runner only when the text is blank (the
   * Ghostty image-only paste) and `allowDefer` is set; the blank text still
   * goes in. With no outcome, the text goes in as sanitized literal text.
   */
  private insertPasted(text: string, source: PasteSource, allowDefer = true): boolean {
    const hooks = this.host.pasteHooks()
    const out = hooks.run(hooks.event(text, source))
    if (out?.kind === "insert") return this.insertLiteral(out.text)
    if (out?.kind === "defer" && allowDefer && !/\S/.test(text)) this.asyncPaste.run(out.run)
    return this.insertLiteral(text)
  }

  /**
   * Ctrl+V, in this order (W-2):
   * 1. The chain on "" (source "clipboard"): a sync `insert` (the Linux sync
   *    clipboard image) ends the flow. A `defer` is not run here.
   * 2. The clipboard text. When it is not empty, the chain runs on it: an
   *    `insert` wins, else the literal text. A `defer` is not run.
   * 3. When the text is empty or null: the `defer` of step 1 (the media
   *    hook's async clipboard image read) runs.
   */
  private clipboardPaste(): boolean {
    const hooks = this.host.pasteHooks()
    const first = hooks.run(hooks.event("", "clipboard"))
    if (first?.kind === "insert") return this.insertLiteral(first.text)
    const text = this.host.clipboardPasteText()
    if (text != null && text.length > 0) return this.insertPasted(text, "clipboard", false)
    if (first?.kind === "defer") this.asyncPaste.run(first.run)
    return false
  }

  /**
   * Insert text as typed literal text: printables and TAB, with CR, LF, CRLF
   * and LFCR as one newline each. Control bytes (ESC, C0) are dropped.
   */
  private insertLiteral(text: string): boolean {
    const buf = this.host.buf
    let changed = false
    let run = ""
    const flush = () => {
      if (!run) return
      buf.insert(run)
      run = ""
      changed = true
    }
    for (let i = 0; i < text.length; ) {
      const cp = text.codePointAt(i)
      if (cp === undefined) break
      const ch = String.fromCodePoint(cp)
      i += ch.length
      if (ch === "\r" || ch === "\n") {
        flush()
        if (i < text.length) {
          const next = text[i]
          if ((ch === "\r" && next === "\n") || (ch === "\n" && next === "\r")) {
            i += 1
          }
        }
        buf.newline()
        changed = true
        continue
      }
      if (ch === "\t" || isPrintableChar(ch)) run += ch
    }
    flush()
    return changed
  }
}

export { stripEscapeSequences }
