/**
 * Keep mdstream's live preview on one terminal row after the terminal shrinks.
 *
 * mdstream draws the line that is not complete yet as raw text on one row, and
 * later clears that row with `CR ESC[K`. It sizes the row with the `COLUMNS`
 * value from its spawn. On a terminal that is narrower now, such a preview
 * wraps, the erase clears only the last physical row, and the rest stays in
 * scrollback.
 *
 * {@link PreviewRowFilter} reads mdstream's output and draws a one-row version
 * of each preview that is too wide. A line that ends with a line feed is
 * committed output and passes through unchanged.
 *
 * Accepted limit: a preview painted BEFORE the shrink can leave one wrapped
 * prefix on a terminal that reflows. Reflow and truncation look the same from
 * here, and one more cursor-up could erase earlier output.
 *
 * @module ui/formatter/preview-row-filter
 */

import { effectiveDisplayWidth } from "../../terminal/nerd-glyph-width.ts"

/**
 * Longest open row to keep, in UTF-16 units. A preview is at most one spawn
 * width long. Only a committed line that arrives in many pieces gets here.
 */
export const MAX_OPEN_ROW = 16_384

/** Clear the current row. mdstream uses the same bytes. */
const ERASE_ROW = "\r\x1b[K"

/** The dim mark that replaces the cut text. mdstream uses the same bytes. */
const CUT_MARK = "\x1b[2m…\x1b[0m"

const SGR_RESET = "\x1b[0m"
const LINK_CLOSE = "\x1b]8;;\x1b\\"

/** Terminal tab stops. */
const TAB_CELLS = 8

/** A row boundary: a line feed, or one of mdstream's two erase forms. */
const BOUNDARY_RE = /\n|(?:\u001b\[\d*A)?\r\u001b\[0?[JK]/gu

/** The start of an erase at the end of a chunk. It paints nothing. */
const PARTIAL_ERASE_RE = /(?:\u001b\[\d*A\r?|\r)$/u

/** One escape sequence: CSI, OSC, another string sequence, or a short form. */
const ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[^[\]PX^_]|)/gu

/** Escapes that set a style or a link and do not move the cursor. */
const STYLE_RE = /^\u001b(?:\[[0-9:;]*m$|\])/u

const SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** One grapheme with its width, or one escape sequence with no cells. */
interface RowItem {
  readonly text: string
  readonly cells: number
  readonly escape: boolean
}

/**
 * Cells of one grapheme. Terminals disagree on emoji sequences, so take the
 * larger of the two models: a short preview is fine, a wrapped one is not.
 */
function graphemeCells(grapheme: string): number {
  return Math.max(effectiveDisplayWidth(grapheme), Bun.stringWidth(grapheme))
}

/** Split a row into graphemes and escapes. Tabs become spaces. */
function rowItems(row: string): RowItem[] {
  const items: RowItem[] = []
  let col = 0
  const addText = (text: string) => {
    for (const { segment } of SEGMENTER.segment(text)) {
      if (segment === "\t") {
        const count = TAB_CELLS - (col % TAB_CELLS)
        for (let i = 0; i < count; i++) items.push({ text: " ", cells: 1, escape: false })
        col += count
        continue
      }
      const code = segment.charCodeAt(0)
      // Other controls paint nothing, and some of them move the cursor.
      if (code < 0x20 || code === 0x7f) continue
      const cells = graphemeCells(segment)
      items.push({ text: segment, cells, escape: false })
      col += cells
    }
  }
  let pos = 0
  for (const match of row.matchAll(ESCAPE_RE)) {
    addText(row.slice(pos, match.index))
    items.push({ text: match[0], cells: 0, escape: true })
    pos = match.index + match[0].length
  }
  addText(row.slice(pos))
  return items
}

/**
 * Fit one row into `columns` cells.
 *
 * @param row - Row text, without a line feed. It can contain escapes.
 * @param columns - Cells available. At least 1.
 * @returns `null` when the row fits as it is. Otherwise a dim ellipsis and the
 *   newest whole graphemes that fit, in the style they have in `row`.
 */
export function clipRow(row: string, columns: number): string | null {
  const items = rowItems(row)
  if (items.reduce((sum, item) => sum + item.cells, 0) <= columns) return null

  let start = items.length
  let room = columns - 1
  while (start > 0 && items[start - 1].cells <= room) {
    start--
    room -= items[start].cells
  }
  // Keep the styles and links of the cut part: the tail can depend on them.
  const kept = items.filter((item, i) => (item.escape ? STYLE_RE.test(item.text) : i >= start))
  return CUT_MARK + kept.map((item) => item.text).join("")
}

/**
 * Stateful filter for the stdout of one mdstream process. Call {@link push}
 * for each chunk and {@link flush} at EOF. Each chunk must end outside an
 * escape sequence (see `AnsiStreamBuffer`).
 */
export class PreviewRowFilter {
  /** Full text of the open row, since the last line feed or erase. */
  private row = ""
  /** True while the terminal shows a clipped version of {@link row}. */
  private clipped = false
  /** True while the open row is longer than {@link MAX_OPEN_ROW}: pass it on. */
  private oversize = false
  /** Start of an erase from the end of the last chunk. */
  private partialErase = ""

  /**
   * Create a filter for one mdstream process.
   *
   * @param spawnColumns - The width mdstream uses. At this live width or
   *   wider, the bytes do not change. Use `Infinity` when it is not known.
   */
  constructor(private readonly spawnColumns: number) {}

  /**
   * Filter one chunk.
   *
   * @param chunk - Decoded mdstream output.
   * @param columns - Live terminal width, or `undefined` when not known.
   * @returns The text to write now. It can be empty.
   */
  push(chunk: string, columns: number | undefined): string {
    let text = this.partialErase + chunk
    this.partialErase = PARTIAL_ERASE_RE.exec(text)?.[0] ?? ""
    text = text.slice(0, text.length - this.partialErase.length)

    const limit = this.clipLimit(columns)
    let out = ""
    let pos = 0
    for (const match of text.matchAll(BOUNDARY_RE)) {
      const part = text.slice(pos, match.index)
      if (match[0] === "\n") {
        out += `${this.showFullRow()}${part}\n`
      } else {
        out += this.paint(part, limit)
        // A clipped row is one physical row, so do not move up from it.
        out += this.clipped ? ERASE_ROW : match[0]
      }
      this.closeRow()
      pos = match.index + match[0].length
    }
    return out + this.paint(text.slice(pos), limit)
  }

  /** EOF: show an open row in full, and drain what is held back. */
  flush(): string {
    const out = this.showFullRow() + this.partialErase
    this.reset()
    return out
  }

  /** Forget the open row and write nothing. */
  reset(): void {
    this.closeRow()
    this.partialErase = ""
  }

  /** Cells for a preview, or `null` when mdstream's own row width is safe. */
  private clipLimit(columns: number | undefined): number | null {
    if (columns === undefined || !Number.isFinite(columns)) return null
    const live = Math.floor(columns)
    return live > 0 && live < this.spawnColumns ? live : null
  }

  private closeRow(): void {
    this.row = ""
    this.clipped = false
    this.oversize = false
  }

  /** Add text to the open row and return the bytes that show it. */
  private paint(part: string, limit: number | null): string {
    if (part.length === 0 || this.oversize) return part
    const erase = this.eraseSeq()
    this.row += part
    if (this.row.length > MAX_OPEN_ROW) {
      const out = this.clipped ? erase + this.row : part
      this.closeRow()
      this.oversize = true
      return out
    }
    const clip = limit === null ? null : clipRow(this.row, limit)
    if (clip !== null) {
      this.clipped = true
      return erase + clip
    }
    if (!this.clipped) return part
    this.clipped = false
    return erase + this.row
  }

  /** Replace a clipped row with its full text. Empty when nothing is clipped. */
  private showFullRow(): string {
    if (!this.clipped) return ""
    this.clipped = false
    return this.eraseSeq() + this.row
  }

  /**
   * Clear the open row before a repaint. First close the styles that the row
   * opened, because the repaint starts again from its first character.
   */
  private eraseSeq(): string {
    if (this.row.length === 0) return ""
    const link = this.row.includes("\x1b]8;") ? LINK_CLOSE : ""
    const style = this.row.includes("\x1b[") ? SGR_RESET : ""
    return link + style + ERASE_ROW
  }
}
