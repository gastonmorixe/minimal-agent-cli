import { toCellText } from "../ui/format/text.ts"
import { type LiveCursor, liveAreaRowBudget } from "../ui/live-area-fit.ts"

interface EditorLayout {
  head: string[]
  statusGap: boolean
  indicator: string | null
  lines: string[]
  cursor: LiveCursor
  footer: string[]
  defaultFooter: boolean
  /** The picker has already sized these rows to leave space for input. */
  pinnedFooter?: boolean
  rows?: number
  columns?: number
  hasInputBeforeCursor?: boolean
  /** The rows of an open panel, between the head and the editor. They never give way (RW-132). */
  panel?: string[]
  /** The cursor column on the first panel row. Absent: the cursor is in the editor. */
  panelCursor?: number
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Scroll a full painted row by one grapheme to leave a free cursor cell. */
function exactFillTail(frame: EditorLayout): string | undefined {
  const { columns, cursor, lines } = frame
  if (!frame.hasInputBeforeCursor || !columns || cursor.col !== 0 || lines[cursor.row] !== "") {
    return undefined
  }
  const text = toCellText(lines[cursor.row - 1] ?? "")
  if (Bun.stringWidth(text) !== columns) return undefined
  const first = graphemes.segment(text).containing(0)
  const tail = text.slice(first?.segment.length)
  return tail && Bun.stringWidth(tail) < columns ? tail : undefined
}

/**
 * The layout with an open panel. The rows give way in this order: the status
 * gap, the head from its top (the tool tree before the queue), the blank above
 * the footer, the scroll indicator, the upper footer rows, the editor window.
 * Each panel row and the cursor row of the editor always stay.
 */
function panelLayout(frame: EditorLayout, panel: string[], limit: number) {
  const { head, indicator, lines, cursor, footer } = frame
  const room = limit - panel.length
  const reserved = frame.pinnedFooter ? footer.length : Math.min(1, footer.length)
  const height = Math.max(1, Math.min(lines.length, room - reserved))
  const start = Math.max(0, cursor.row + 1 - height)
  const left = Math.max(0, room - height)
  const tail =
    left >= footer.length
      ? footer
      : left > 0
        ? [...footer.slice(0, left - 1), ...footer.slice(-1)]
        : []
  let free = left - tail.length
  const scroll = indicator !== null && free > 0 ? [indicator] : []
  free -= scroll.length
  const spacer = tail.length > 0 && free > 0 ? [""] : []
  free -= spacer.length
  const top = head.slice(Math.max(0, head.length - free))
  if (frame.statusGap && free > head.length) top.push("")
  const above = top.length + panel.length + scroll.length
  return {
    lines: [...top, ...panel, ...scroll, ...lines.slice(start, start + height), ...spacer, ...tail],
    cursor:
      frame.panelCursor === undefined
        ? { row: above + cursor.row - start, col: cursor.col }
        : { row: top.length, col: frame.panelCursor },
  }
}

/** Fit the footer before the compositor cuts rows from the bottom. */
export function editorLayout(frame: EditorLayout): { lines: string[]; cursor: LiveCursor } {
  const { head, indicator, lines, cursor, footer } = frame
  const hardLimit = liveAreaRowBudget(frame.rows)
  if (frame.panel?.length) return panelLayout(frame, frame.panel, hardLimit)
  const reserved = frame.pinnedFooter ? footer.length : Number(frame.defaultFooter)
  const available = Math.max(1, hardLimit - reserved)
  // The renderer parks an exact-fill cursor on a virtual blank row. Keep
  // that wrap unless it would hide the entire active draft.
  if (available === 1) {
    const tail = exactFillTail(frame)
    if (tail) {
      const kept = footer.slice(Math.max(0, footer.length - (hardLimit - 1)))
      return { lines: [tail, ...kept], cursor: { row: 0, col: Bun.stringWidth(tail) } }
    }
  }
  const budget = frame.defaultFooter || frame.pinnedFooter ? hardLimit : Number.POSITIVE_INFINITY
  const spare = budget - head.length - lines.length - footer.length
  if (spare < 0) {
    // A single logical line can wrap past the entire viewport.
    const height = Math.min(lines.length, available)
    const start = Math.max(0, cursor.row + 1 - height)
    const prefix = head.slice(0, available - height)
    const remaining = budget - prefix.length - height
    // Keep earlier diagnostics before lower rows, except for the final status.
    const tail = remaining > 0 ? [...footer.slice(0, remaining - 1), ...footer.slice(-1)] : []
    return {
      lines: [...prefix, ...lines.slice(start, start + height), ...tail],
      cursor: { row: prefix.length + cursor.row - start, col: cursor.col },
    }
  }
  // Drop the footer spacer first, then the status gap, then the indicator.
  const prefix = [...head]
  const showIndicator = indicator !== null && spare > 0
  if (frame.statusGap && spare > Number(showIndicator)) prefix.push("")
  if (showIndicator) prefix.push(indicator)
  const spacer = footer.length && prefix.length + lines.length + footer.length < budget ? [""] : []
  return {
    lines: [...prefix, ...lines, ...spacer, ...footer],
    cursor: { row: prefix.length + cursor.row, col: cursor.col },
  }
}
