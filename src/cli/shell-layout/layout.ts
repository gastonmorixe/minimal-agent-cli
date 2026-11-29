/**
 * Fits-or-breaks printer for the shell layout tree.
 *
 * A node prints flat (as its exact source text) when it fits the rest of the
 * row. Else the printer breaks the outermost level first: list items on own
 * rows, `&&` `||` `|` lead indented rows, compound bodies and payload blocks
 * indent 2, and long simple commands wrap with a ` \` mark.
 *
 * @module cli/shell-layout/layout
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import type { CompNode, Hl, ListNode, Node, Word } from "./tree"

/** A char range in a row text. */
export type Range = { start: number; end: number }

/** One output row. `marks` are the ranges that the layout added. */
export type ShellLayoutRow = {
  /** The row text. */
  text: string
  /** Ranges of `text` that are layout marks (` \`, `↩`), not command text. */
  marks?: Range[]
  /** Ranges of `text` to highlight. */
  spans?: (Range & { kind: "op" | "keyword" })[]
}

const WRAP = " \\"
const CHUNK = "↩"
const INDENT = 2
const WRAP_INDENT = 4
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" })

const charWidth = (c: string): number => displayWidth(c)

/** The row printer. */
export class Printer {
  readonly rows: ShellLayoutRow[] = []
  private text = ""
  private col = 0
  private marks: Range[] = []
  private spans: (Range & { kind: "op" | "keyword" })[] = []
  private started = false

  constructor(
    private readonly width: number,
    private readonly top: string,
    private readonly hl: Hl[],
  ) {}

  /** Clamp an indent so a row keeps room for text. */
  private ind(n: number): number {
    return Math.max(0, Math.min(n, Math.floor(this.width / 2)))
  }

  /** True when nothing but indent is on the current row. */
  private get atStart(): boolean {
    return this.text.trim() === ""
  }

  /** Close the current row and open a new one at `indent`. */
  newRow(indent: number): void {
    if (this.started) this.flush()
    this.started = true
    const n = this.ind(indent)
    this.text = " ".repeat(n)
    this.col = n
  }

  /** Open a new row unless the current row is empty. */
  private freshRow(indent: number): void {
    if (!this.started || !this.atStart) this.newRow(indent)
    else {
      const n = this.ind(indent)
      this.text = " ".repeat(n)
      this.col = n
    }
  }

  private flush(): void {
    const row: ShellLayoutRow = { text: this.text.replace(/\s+$/, "") }
    if (this.marks.length > 0) row.marks = this.marks
    if (this.spans.length > 0) row.spans = this.spans
    this.rows.push(row)
    this.marks = []
    this.spans = []
  }

  /** Close the last row and return all rows. */
  end(): ShellLayoutRow[] {
    if (this.started) this.flush()
    this.started = false
    return this.rows
  }

  private mark(s: string): void {
    this.marks.push({ start: this.text.length, end: this.text.length + s.length })
    this.text += s
    this.col += displayWidth(s)
  }

  private raw(s: string, kind?: "op" | "keyword"): void {
    if (kind) this.spans.push({ start: this.text.length, end: this.text.length + s.length, kind })
    this.text += s
    this.col += displayWidth(s)
  }

  /** Width of `s` when it has no newline and is short enough to be cheap, else Infinity. */
  private flatWidth(s: string): number {
    if (s.includes("\n") || s.length > this.width * 4) return Number.POSITIVE_INFINITY
    return displayWidth(s)
  }

  /** True when `s` fits on the current row with `reserve` cells left. */
  private fits(s: string, reserve = 0): boolean {
    return this.col + this.flatWidth(s) + reserve <= this.width
  }

  /** Print a text that can be wider than the row: chunk it with `↩`. Newlines are row breaks. */
  text1(s: string, indent: number, kind?: "op" | "keyword", reserve = 0): void {
    const lines = s.split("\n")
    for (let li = 0; li < lines.length; li++) {
      if (li > 0) this.newRow(indent)
      const line = lines[li] ?? ""
      const tail = li === lines.length - 1 ? Math.min(reserve, Math.floor(this.width / 4)) : 0
      if (this.fits(line, tail)) {
        this.raw(line, kind)
        continue
      }
      const chars = Array.from(SEGMENTER.segment(line), (g) => g.segment)
      const suffix: number[] = new Array(chars.length + 1).fill(0)
      for (let q = chars.length - 1; q >= 0; q--)
        suffix[q] = (suffix[q + 1] ?? 0) + charWidth(chars[q] ?? "")
      let piece = ""
      let w = 0
      for (let q = 0; q < chars.length; q++) {
        const c = chars[q] ?? ""
        const cw = charWidth(c)
        if (this.col + w + (suffix[q] ?? 0) + tail <= this.width) {
          piece += chars.slice(q).join("")
          break
        }
        const need = q === chars.length - 1 ? Math.max(1, tail) : 1
        if (this.col + w + cw + need > this.width && piece !== "") {
          this.raw(piece, kind)
          this.mark(CHUNK)
          this.newRow(indent)
          piece = ""
          w = 0
        }
        piece += c
        w += cw
      }
      this.raw(piece, kind)
    }
  }

  /** Print a source range flat, with its highlight spans. */
  private flat(a: number, b: number): void {
    const s = this.top.slice(a, b)
    const base = this.text.length
    let lo = 0
    let hi = this.hl.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((this.hl[mid]?.start ?? 0) < a) lo = mid + 1
      else hi = mid
    }
    for (let q = lo; q < this.hl.length; q++) {
      const h = this.hl[q]
      if (!h || h.start >= b) break
      if (h.start >= a && h.end <= b)
        this.spans.push({ start: base + h.start - a, end: base + h.end - a, kind: h.kind })
    }
    this.text += s
    this.col += displayWidth(s)
  }

  private fitsNode(n: Node, reserve = 0): boolean {
    return n.b > n.a && this.fits(this.top.slice(n.a, n.b), reserve)
  }

  /** Print any node at `indent`. */
  node(n: Node, indent: number, reserve = 0): void {
    if (n.t === "verb") {
      this.freshRow(indent)
      this.text1(n.text, indent)
      return
    }
    if (n.t !== "list" && this.fitsNode(n, reserve)) {
      this.flat(n.a, n.b)
      return
    }
    if (n.t === "list") this.list(n, indent, reserve)
    else if (n.t === "chain") {
      this.node(n.first, indent, n.rest.length > 0 ? 0 : reserve)
      for (const r of n.rest) {
        this.newRow(indent + INDENT)
        this.raw(r.op.text, "op")
        if (r.node.b > r.node.a || (r.node.t === "cmd" && r.node.words.length > 0)) this.raw(" ")
        this.node(r.node, indent + INDENT, r === n.rest[n.rest.length - 1] ? reserve : 0)
      }
    } else if (n.t === "cmd") this.words(n.words, indent, reserve)
    else this.comp(n, indent, reserve)
  }

  /** Print a list: flat when the whole list fits, else one item per row. */
  list(n: ListNode, indent: number, reserve = 0): void {
    if (n.items.length > 0 && this.fitsNode(n, reserve)) {
      this.flat(n.a, n.b)
      return
    }
    let first = true
    for (const it of n.items) {
      if (!first || !this.atStart) this.freshRow(indent)
      first = false
      const sw = it.sep ? displayWidth(it.sep.text) + (it.sep.glue ? 0 : 1) : 0
      this.node(it.node, indent, it === n.items[n.items.length - 1] ? sw + reserve : sw)
      if (it.sep) {
        if (!it.sep.glue) this.raw(" ")
        this.text1(it.sep.text, indent, it.sep.kind)
      }
    }
  }

  private comp(n: CompNode, indent: number, reserve = 0): void {
    for (let k = 0; k < n.parts.length; k++) {
      const p = n.parts[k]
      if (!p) continue
      if (k > 0) this.freshRow(indent)
      this.words(p.head, indent, k === n.parts.length - 1 ? reserve : 0)
      if (p.body && p.body.items.length > 0) {
        this.newRow(indent + INDENT)
        this.list(p.body, indent + INDENT)
      }
    }
  }

  /** Cells to keep free after word `k`: its glued followers, then a wrap mark or the caller reserve. */
  private after(ws: Word[], k: number, reserve: number): number {
    let n = 0
    let j = k + 1
    for (; j < ws.length; j++) {
      const x = ws[j]
      if (!x || !x.glue || x.t !== "w" || x.text.includes("\n")) break
      n += displayWidth(x.text)
    }
    return n + (j < ws.length ? WRAP.length : reserve)
  }

  /** Print the words of a command, wrapping with ` \` when a word does not fit. */
  words(ws: Word[], indent: number, reserve = 0): void {
    const wrapIndent = indent + WRAP_INDENT
    for (let k = 0; k < ws.length; k++) {
      const w = ws[k]
      if (!w) continue
      if (w.t === "nl") {
        this.newRow(wrapIndent)
        continue
      }
      const sep = k > 0 && !w.glue && !this.atStart ? " " : ""
      const head = w.t === "pay" ? (w.open ?? "") : (w.text.split("\n", 1)[0] ?? "")
      const more = this.after(ws, k, reserve)
      if (sep !== "" && !this.fits(sep + head, w.t === "pay" || head !== w.text ? 0 : more)) {
        this.mark(WRAP)
        this.newRow(wrapIndent)
      } else this.raw(sep)
      if (w.t === "pay" && w.body) {
        this.raw(head)
        this.newRow(indent + INDENT)
        this.list(w.body, indent + INDENT)
        this.newRow(indent)
        this.raw(w.close ?? "")
      } else {
        // A word with a newline holds verbatim lines (a heredoc body, a quoted
        // multi-line string). Its later lines keep column 0 and get no indent.
        this.text1(w.text, w.text.includes("\n") ? 0 : wrapIndent, w.kind, more)
      }
    }
  }
}

/**
 * Word wrap raw text: the fallback when the tree printer fails.
 *
 * @param command - The command text.
 * @param width - The row width.
 * @returns The rows.
 */
export function wrapRaw(command: string, width: number): ShellLayoutRow[] {
  const p = new Printer(width, command, [])
  for (const line of command.split("\n")) {
    p.newRow(0)
    const ws = line
      .split(/[ \t]+/)
      .filter((x) => x !== "")
      .map((text, k): Word => ({ t: "w", text, glue: k === 0 }))
    p.words(ws, 0)
  }
  return p.end()
}
