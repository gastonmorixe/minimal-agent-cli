/**
 * The key routes of an overlay: which keys a modal or a panel takes, and the
 * name of each key that goes to the `editor.key` hook. `key-dispatch.ts` reads
 * the bytes and calls these functions.
 *
 * With `panelKeys` absent or null, each answer is the answer for a modal or for
 * no overlay, as before the panel mode.
 *
 * @module editor/key-routes
 */

import type { EditorBuffer } from "../input/editor-buffer.ts"
import {
  findCsiEnd,
  hasModifier,
  isPrintableChar,
  isTypableKeyCode,
  type ParsedKey,
  parseCsiUKey,
  parseXtermOtherKey,
} from "../input/key-codec.ts"
import type { PanelKeys } from "./panel-mode.ts"
import { BRACKETED_PASTE_START } from "./types.ts"

/** The part of the key dispatch host that tells which overlay is open. */
export interface OverlayState {
  isOverlayOwned(): boolean
  panelKeys?(): PanelKeys | null
}

/** The part of the key dispatch host that the routes drive. */
export interface RouteHost extends OverlayState {
  readonly buf: EditorBuffer
  dispatchKeyHook(key: string, extra?: { text?: string }): boolean
  tryQueueNav(key: string): boolean
  clipboardPasteText(): string | null
}

/** The key mode of the open panel, or null. */
export function panelMode(host: OverlayState): PanelKeys | null {
  return host.panelKeys?.() ?? null
}

/** Offer a key to the submit queue. It is off in the staged editor of a panel. */
export function queueNav(host: RouteHost, key: string): boolean {
  return panelMode(host) !== "editor" && host.tryQueueNav(key)
}

/** Offer Alt+Enter to the hook. In the staged editor it is always a new line. */
export function altEnterHook(host: RouteHost): boolean {
  return panelMode(host) !== "editor" && host.dispatchKeyHook("Alt+Enter")
}

/** True when the keys go to the hook only: a modal, or a panel with `panel`. */
export function takesKeys(host: OverlayState): boolean {
  const mode = panelMode(host)
  return mode === null ? host.isOverlayOwned() : mode === "panel"
}

/** True when `Esc` goes to the overlay at once: each overlay, but not `none`. */
export function takesEsc(host: OverlayState): boolean {
  const mode = panelMode(host)
  return mode === null ? host.isOverlayOwned() : mode !== "none"
}

/**
 * How many bytes of `pending` are one Escape key for an overlay, or 0 when the
 * ESC starts a sequence. ESC CR can be Alt+Enter or a fast Escape and Enter:
 *
 * 1. A modal reads Escape, and the Enter comes next.
 * 2. A panel with `panel` reads Escape and drops the Enter. The Escape can put
 *    the draft back, and the Enter must not send it.
 * 3. The staged editor reads Alt+Enter.
 */
export function escapeLength(host: OverlayState, pending: string): number {
  if (!takesEsc(host)) return 0
  if (pending.startsWith("\x1b\x1b")) return 1
  const enter = /^[\x1b](?:\r\n|\n\r|\r|\n)/.exec(pending)
  if (!enter || !takesKeys(host)) return 0
  return panelMode(host) === "panel" ? enter[0].length : 1
}

/** The form that the dispatch switch reads, and the hook name, of each key. */
const NAV = {
  up: ["\x1b[A", "ArrowUp"],
  down: ["\x1b[B", "ArrowDown"],
  right: ["\x1b[C", "ArrowRight"],
  left: ["\x1b[D", "ArrowLeft"],
  home: ["\x1b[H", "Home"],
  end: ["\x1b[F", "End"],
  pageUp: ["\x1b[5~", "PageUp"],
  pageDown: ["\x1b[6~", "PageDown"],
  delete: ["\x1b[3~", "Delete"],
} as const

type NavKey = (typeof NAV)[keyof typeof NAV]

/** Number and final byte of each encoding. The codes over 57416 are the keypad. */
const NAV_CODES: ReadonlyMap<string, NavKey> = new Map<string, NavKey>([
  ["1A", NAV.up],
  ["1B", NAV.down],
  ["1C", NAV.right],
  ["1D", NAV.left],
  ["1H", NAV.home],
  ["1F", NAV.end],
  ["1~", NAV.home],
  ["3~", NAV.delete],
  ["4~", NAV.end],
  ["5~", NAV.pageUp],
  ["6~", NAV.pageDown],
  ["7~", NAV.home],
  ["8~", NAV.end],
  ["57349u", NAV.delete],
  ["57350u", NAV.left],
  ["57351u", NAV.right],
  ["57352u", NAV.up],
  ["57353u", NAV.down],
  ["57354u", NAV.pageUp],
  ["57355u", NAV.pageDown],
  ["57356u", NAV.home],
  ["57357u", NAV.end],
  ["57417u", NAV.left],
  ["57418u", NAV.right],
  ["57419u", NAV.up],
  ["57420u", NAV.down],
  ["57421u", NAV.pageUp],
  ["57422u", NAV.pageDown],
  ["57423u", NAV.home],
  ["57424u", NAV.end],
  ["57426u", NAV.delete],
])

/** Caps Lock and Num Lock. They do not change a navigation key. */
const LOCK_BITS = 64 | 128

/**
 * Rewrite a navigation key at the start of `input` to its CSI form, so one
 * switch reads the CSI, SS3, kitty and keypad encodings. A key with Shift, Alt
 * or Ctrl, a key release and each other input come back with no change.
 */
export function normalizeNav(input: string): string {
  const ss3 = /^[\x1b]O([ABCDHF])/.exec(input)
  if (ss3) return `\x1b[${ss3[1]}${input.slice(3)}`
  if (!input.startsWith("\x1b[")) return input
  const end = findCsiEnd(input)
  if (end === null) return input
  const parts = /^(\d*)(?:;(\d+)(?::(\d+))?)?(\D)$/.exec(input.slice(2, end + 1))
  if (!parts) return input
  const [, number, modifiers, event, final] = parts
  if (((Number(modifiers ?? 1) - 1) & ~LOCK_BITS) !== 0 || event === "3") return input
  const nav = NAV_CODES.get(`${number || "1"}${final}`)
  return nav ? nav[0] + input.slice(end + 1) : input
}

/**
 * The hook name of `Home`, `End`, `PageUp` or `PageDown`, else null. In the
 * staged editor the hook sees these keys first. The switch of the dispatch does
 * that for the arrows.
 */
export function pageKey(seq: string): string | null {
  for (const key of [NAV.home, NAV.end, NAV.pageUp, NAV.pageDown]) {
    if (key[0] === seq) return key[1]
  }
  return null
}

/**
 * Where a whole escape sequence goes in the key mode `panel`:
 *
 * 1. A list: the keys for the hook. An empty list: the key does nothing.
 * 2. `clipboard`: Ctrl+V.
 * 3. `pass`: not a key of the panel (Ctrl+C, Escape, Shift+Tab, Alt+M and the
 *    start of a paste). The normal dispatch handles it.
 */
export function panelSequence(seq: string): readonly string[] | "clipboard" | "pass" {
  if (seq === BRACKETED_PASTE_START || seq === "\x1b[Z" || seq === "\x1bm") return "pass"
  for (const nav of Object.values(NAV)) if (nav[0] === seq) return [nav[1]]
  const key = parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
  if (!key || key.eventType !== 1) return []
  const { code, modifiers, text } = key
  const shift = hasModifier(modifiers, 0)
  const alt = hasModifier(modifiers, 1)
  const ctrl = hasModifier(modifiers, 2)
  const plain = !shift && !alt && !ctrl
  if (ctrl && !alt && code === 99) return "pass"
  if (ctrl && !alt && code === 118) return "clipboard"
  if (code === 27) return plain ? "pass" : []
  if (code === 9) return plain ? ["Tab"] : shift && !alt ? "pass" : []
  if (alt && (code === 109 || code === 77)) return "pass"
  if (code === 10 || code === 13) return plain ? ["Enter"] : []
  if (code === 127) return plain ? ["Backspace"] : []
  if (text && !ctrl) return Array.from(text).filter(isPrintableChar)
  return plain && isTypableKeyCode(code) ? [String.fromCodePoint(code)] : []
}

/** The hook key of one byte or character in the key mode `panel`, else null. */
export function panelChar(char: string): string | null {
  if (char === "\x7f" || char === "\x08") return "Backspace"
  if (char === "\t") return "Tab"
  return isPrintableChar(char) ? char : null
}

/**
 * Text as typed literal text: printables and TAB, with CR, LF, CRLF and LFCR as
 * one LF each. Control bytes (ESC, C0) are dropped.
 */
export function literalText(text: string): string {
  let out = ""
  for (const ch of text.replace(/\r\n|\n\r|\r/g, "\n")) {
    if (ch === "\n" || ch === "\t" || isPrintableChar(ch)) out += ch
  }
  return out
}

/**
 * Insert text as typed literal text (see {@link literalText}). With a panel
 * that takes the keys, the text goes to the hook as the key `Paste`.
 */
export function insertLiteral(host: RouteHost, raw: string): boolean {
  const text = literalText(raw)
  if (text.length === 0) return false
  if (panelMode(host) === "panel") {
    host.dispatchKeyHook("Paste", { text })
    return true
  }
  for (const [i, line] of text.split("\n").entries()) {
    if (i > 0) host.buf.newline()
    if (line) host.buf.insert(line)
  }
  return true
}

/**
 * One byte or character in the key mode `panel`. The buffer stays as is.
 * Returns the bytes that are still to read.
 */
export function panelByte(host: RouteHost, char: string, rest: string): string {
  if (char === "\r" || char === "\n") {
    // A bare LF is Shift+Enter: nothing. CR, CRLF and LFCR are one Enter.
    const pair = rest.startsWith(char === "\r" ? "\n" : "\r")
    if (char === "\r" || pair) host.dispatchKeyHook("Enter")
    return pair ? rest.slice(1) : rest
  }
  if (char === "\x16") insertLiteral(host, host.clipboardPasteText() ?? "")
  const key = panelChar(char)
  if (key !== null) host.dispatchKeyHook(key)
  return rest
}

/** Offer an escape sequence to the open panel. True: the editor must not see it. */
export function panelEscape(host: RouteHost, seq: string): boolean {
  const mode = panelMode(host)
  if (mode === "editor") {
    const key = pageKey(seq)
    return key !== null && host.dispatchKeyHook(key)
  }
  if (mode !== "panel") return false
  const route = panelSequence(seq)
  if (route === "pass") return false
  if (route === "clipboard") insertLiteral(host, host.clipboardPasteText() ?? "")
  else for (const key of route) host.dispatchKeyHook(key)
  return true
}

/** The complete CSI-u or xterm key at the start of `pending`, else null. */
function headKey(pending: string): ParsedKey | null {
  if (!pending.startsWith("\x1b[")) return null
  const end = findCsiEnd(pending)
  if (end === null) return null
  const seq = pending.slice(0, end + 1)
  return parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
}

/**
 * True when `pending` starts with Ctrl+C as kitty `\x1b[99;5u` or xterm
 * `\x1b[27;5;99~`. The dispatch must know it BEFORE it resets the escape hatch,
 * or a fast double Ctrl+C in 2 encodings loses its first time. See
 * `src/bus/abort-quit-keystroke.test.ts`.
 */
export function headIsCsiCtrlC(pending: string): boolean {
  const key = headKey(pending)
  return key !== null && key.code === 99 && hasModifier(key.modifiers, 2)
}

/**
 * True when `pending` starts with a plain Escape as kitty `\x1b[27u` or xterm
 * `\x1b[27;1;27~`. While armed, it goes to the FSM as `esc`, as the bare byte
 * does, and not as `printable`.
 */
export function headIsCsiEsc(pending: string): boolean {
  const key = headKey(pending)
  return key !== null && key.code === 27 && key.modifiers <= 1
}

/**
 * The results of an async paste (an image token) that came while a panel hid
 * the text they belong to. A token of the draft waits for the draft. A token of
 * the staged editor waits only while the list is open.
 */
export class LatePastes {
  private held: { text: string; staged: boolean }[] = []
  private staged = false

  /** Keep where the async step started. One step runs at a time. */
  start(mode: PanelKeys | null): void {
    this.staged = mode === "editor"
  }

  add(text: string): void {
    this.held.push({ text, staged: this.staged })
  }

  /** Take the texts that can go into the live buffer now. */
  take(mode: PanelKeys | null): string[] {
    if (this.held.length === 0 || mode === "panel") return []
    const ready = this.held.filter((item) => mode !== "editor" || item.staged)
    this.held = this.held.filter((item) => !ready.includes(item))
    return ready.map((item) => item.text)
  }

  /** Put the ready texts at the cursor. True when the buffer changed. */
  insertInto(host: RouteHost): boolean {
    const ready = this.take(panelMode(host))
    for (const text of ready) insertLiteral(host, text)
    return ready.length > 0
  }

  clear(): void {
    this.held = []
  }
}
