/**
 * The panel mode of an editor overlay. A modal hides the prompt and takes each
 * key. A panel keeps the prompt on the screen, and its key mode tells where
 * the keys go.
 *
 * {@link PanelMode} holds the saved draft, the key mode, the view of the panel
 * and the facts of the key payload. `editor-controller.ts` has the hooks.
 *
 * @module editor/panel-mode
 */

import { EditorBuffer, type SpanSource } from "../input/editor-buffer.ts"
import { effectiveDisplayWidth } from "../terminal/nerd-glyph-width.ts"
import { toCellText } from "../ui/format/text.ts"
import type { RewindPanelView } from "../ui/rewind-panel-types.ts"
import { renderRewindPanel, rewindEnterBlocked } from "../ui/rewind-panel-view.ts"
import { c } from "../ui/style/ansi.ts"
import { readViewport, type Viewport } from "../ui/viewport.ts"
import type { BufferStyleSpan, EditorKeyPayload } from "./types.ts"

/**
 * Where the keys go while a panel is open.
 *
 * 1. `panel`: to the key hook. The buffer is empty and the saved draft is dim.
 * 2. `editor`: to the editor. `Enter` and `Esc` go to the hook first.
 * 3. `none`: as with no overlay. The panel rows still draw.
 */
export type PanelKeys = "panel" | "editor" | "none"

/** The options of an overlay open. */
export interface OverlayOpts {
  /** Absent is `modal`. */
  mode?: "modal" | "panel"
  /** Only for the mode `panel`. */
  keys?: PanelKeys
}

/** The options of an overlay close. Only a panel reads them. */
export interface OverlayCloseOpts {
  /** `restore` (default) puts the saved draft back. `keep` leaves the buffer. */
  draft?: "restore" | "keep"
}

/** The draft of the user while a panel is open, with its cursor. */
export interface SavedDraft {
  text: string
  row: number
  col: number
}

/** The facts of the host for the `editor.key` payload. */
export interface KeyFacts {
  turnRunning: boolean
  compacting: boolean
  queued: number
}

/** What {@link PanelMode.change} did: nothing, only the keys, or also the buffer. */
export type PanelChange = "same" | "keys" | "buffer"

/** The panel rows of one frame. */
export interface PanelFrame {
  rows: string[]
  /** The cell after the title. Absent when the cursor is in the editor. */
  cursorCol?: number
  terminalRows: number
}

interface PanelRender {
  rows: typeof renderRewindPanel
  enterBlocked: typeof rewindEnterBlocked
}

const RENDER: PanelRender = { rows: renderRewindPanel, enterBlocked: rewindEnterBlocked }

/** The full terminal size. The fallback is the one of `footer-layers.ts`. */
function terminalSize(output: Viewport): { columns: number; rows: number } {
  const { rows = 24, columns = 80 } = readViewport(output)
  return { rows, columns }
}

/** Replace the text of `buf`. The cursor goes to the end. */
export function fillBuffer(buf: EditorBuffer, text: string): void {
  buf.clear()
  if (text.length === 0) return
  const lines = text.split("\n")
  for (const [index, line] of lines.entries()) {
    if (line.length > 0) buf.insert(line)
    if (index < lines.length - 1) buf.newline()
  }
}

/** The overlay state of the editor: no overlay, a modal, or a panel with its keys. */
export class PanelMode {
  /** `null` with no overlay. */
  private mode: "modal" | PanelKeys | null = null
  private saved: SavedDraft | null = null
  /**
   * True while {@link saved} is also in the editor, after a close. The copy
   * stays for one key press, so a modal that opens before it loses nothing.
   */
  private landed = false
  private view: RewindPanelView | null = null
  private suppressed = false
  /** The editor rows of the keys `panel`: the saved draft, for the paint only. */
  private readonly draft: EditorBuffer
  private readFacts: (() => KeyFacts) | null = null
  private escHint = ""
  private escListener: ((text: string) => void) | null = null

  constructor(
    private readonly buf: EditorBuffer,
    private readonly suppressCompletions: (on: boolean) => void,
    spanSource?: SpanSource,
    private readonly render: PanelRender = RENDER,
  ) {
    this.draft = new EditorBuffer(spanSource)
  }

  /** The keys of the open panel. `null` for a modal and with no overlay. */
  get keys(): PanelKeys | null {
    return this.mode === "modal" ? null : this.mode
  }

  /** A modal, or a panel with the keys `panel`. */
  get takesKeys(): boolean {
    return this.mode === "modal" || this.mode === "panel"
  }

  /** Each overlay, but not a panel with the keys `none`. */
  get takesEsc(): boolean {
    return this.mode !== null && this.mode !== "none"
  }

  /** A modal only. */
  get hidesPrompt(): boolean {
    return this.mode === "modal"
  }

  /**
   * Open, change or close the overlay.
   *
   * @param open - False for a close.
   * @param sameOwner - True when the owner of the open overlay opens it again.
   */
  change(open: boolean, sameOwner: boolean, opts?: OverlayOpts & OverlayCloseOpts): PanelChange {
    const before = this.mode
    const next = !open ? null : opts?.mode === "panel" ? (opts.keys ?? "panel") : "modal"
    if (sameOwner && next === before) return "same"
    this.mode = next
    if (!sameOwner || next === "modal") this.view = null
    this.updateCompletions()
    if (next === null) return this.close(before, opts?.draft)

    const wasPanel = before !== null && before !== "modal"
    if (sameOwner && wasPanel && (next === "editor" || next === "none")) return "keys"
    if (before === "none" && next !== "modal") this.prepend(this.buf.toString())
    else if (before === null) this.hold(next !== "modal")
    else if (next !== "modal" && !this.saved) this.hold(true)
    this.buf.clear()
    return "buffer"
  }

  private close(before: PanelMode["mode"], draft: OverlayCloseOpts["draft"]): PanelChange {
    if (before !== "modal" && draft === "keep") {
      this.saved = null
      return "keys"
    }
    // A text that the user typed in the keys `none` and did not send stays.
    if (before === "none") this.prepend(this.buf.toString())
    this.buf.clear()
    if (this.saved) {
      this.load(this.buf, this.saved)
      this.landed = true
    }
    return "buffer"
  }

  /** At an open from the live prompt: take the draft, or keep a copy that is still good. */
  private hold(panel: boolean): void {
    const text = this.buf.toString()
    const sameText = this.landed && this.saved?.text === text
    this.landed = false
    // A modal clears the prompt as always, but for a draft that just came back.
    this.saved = panel || sameText ? { text, row: this.buf.row, col: this.buf.col } : null
  }

  private load(buf: EditorBuffer, draft: SavedDraft): void {
    fillBuffer(buf, draft.text)
    buf.row = draft.row
    buf.col = draft.col
  }

  private prepend(text: string): void {
    if (!this.saved || text.length === 0) return
    const lines = text.split("\n")
    this.saved = this.saved.text
      ? { ...this.saved, text: `${text}\n${this.saved.text}`, row: this.saved.row + lines.length }
      : { text, row: lines.length - 1, col: Array.from(lines.at(-1) ?? "").length }
  }

  /** Put `text` before the saved draft. False when no panel holds the draft. */
  prependToSavedDraft(text: string): boolean {
    if (!this.saved || (this.mode !== "panel" && this.mode !== "editor")) return false
    this.prepend(text)
    return true
  }

  /** A key press: a draft that is in the editor again needs no copy. */
  keyPressed(): void {
    if (!this.landed) return
    this.landed = false
    this.saved = null
  }

  private updateCompletions(): void {
    const on = this.mode === "panel" || this.mode === "editor"
    if (on === this.suppressed) return
    this.suppressed = on
    this.suppressCompletions(on)
  }

  /** Keep the view model. True when the frame must paint again. */
  setView(view: RewindPanelView | null): boolean {
    if (this.keys === null || view === this.view) return false
    this.view = view
    return true
  }

  /** The panel rows for the full terminal size, or `null` with no rows. */
  frame(output: Viewport): PanelFrame | null {
    if (!this.view) return null
    const size = terminalSize(output)
    const rows = this.render.rows(this.view, size.columns, size.rows)
    const title = rows[0]
    if (title === undefined) return null
    return {
      rows,
      ...(this.mode === "panel" && { cursorCol: effectiveDisplayWidth(toCellText(title)) }),
      terminalRows: size.rows,
    }
  }

  /** What the editor rows show: the saved draft, dim, or `null` for the live buffer. */
  dimDraft(): { buf: EditorBuffer; styles: BufferStyleSpan[] } | null {
    if (this.mode !== "panel" || !this.saved) return null
    this.load(this.draft, this.saved)
    const style = c.dim("x").split("x")[0] ?? ""
    return {
      buf: this.draft,
      styles: [{ start: 0, end: Array.from(this.saved.text).length, style }],
    }
  }

  /** The editor rows that fit under the panel: `budget`, or what `limit` leaves. At least 1. */
  editorBudget(budget: number, limit: number, panelRows: number, footerRows: number): number {
    return Math.max(1, Math.min(budget, limit - panelRows - footerRows))
  }

  /** RW-061: the user must see what `Enter` removes. */
  blocksEnter(output: Viewport, resizing: boolean): boolean {
    if (!this.takesEsc || !this.view?.guardsEnter) return false
    const { columns, rows } = terminalSize(output)
    return resizing || this.render.enterBlocked(this.view, columns, rows)
  }

  setKeyFacts(read: () => KeyFacts): void {
    this.readFacts = read
  }

  /** The optional facts of the `editor.key` payload. */
  keyFacts(output: Viewport): Partial<EditorKeyPayload> {
    const { columns, rows } = terminalSize(output)
    return { ...this.readFacts?.(), panel: 1, termColumns: columns, termRows: rows }
  }

  setEscHint(text: string): void {
    this.escHint = text
  }

  onEscPending(listener: (text: string) => void): void {
    this.escListener = listener
  }

  /** The double-Esc timer started. */
  escPending(): void {
    if (this.escHint) this.escListener?.(this.escHint)
  }
}
