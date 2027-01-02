/**
 * The window of editor rows in the live area, and the indicator of the rows
 * that are hidden above it. Extracted from `editor-controller.ts` for its
 * `max-lines` budget, with no change of behavior.
 *
 * @module editor/editor-window
 */

import type { EditorBuffer } from "../input/editor-buffer.ts"
import type { EditorRenderer } from "../ui/editor/renderer.ts"
import { c } from "../ui/style/ansi.ts"

function measureRows(
  renderer: EditorRenderer,
  buf: EditorBuffer,
  firstRow: number,
  endRow: number,
  columns: number | undefined,
): number {
  if (endRow <= firstRow) return 1
  const { lines } = renderer.render(buf, { firstRow, rowCount: endRow - firstRow, columns })
  return Math.max(1, lines.length)
}

/**
 * Run the viewport/window calculation for a given physical-row content
 * budget. Does not mutate any state; returns the computed values.
 */
export function fitWindow(
  renderer: EditorRenderer,
  buf: EditorBuffer,
  cols: number | undefined,
  budget: number,
  startVTop: number,
): { vTop: number; windowEnd: number } {
  const measure = (first: number, end: number) => measureRows(renderer, buf, first, end, cols)
  let vTop = startVTop
  if (buf.row < vTop) vTop = buf.row
  const totalLogical = buf.lines.length
  // Tentatively grow the window to include the cursor row, then trim
  // from the top until it fits in the physical budget.
  let windowEnd = Math.max(buf.row + 1, vTop + 1)
  if (windowEnd > totalLogical) windowEnd = totalLogical
  let physicalRows = measure(vTop, windowEnd)
  while (physicalRows > budget && vTop < buf.row) {
    vTop += 1
    physicalRows = measure(vTop, windowEnd)
  }
  // Try to extend the window downward to fill remaining budget.
  while (windowEnd < totalLogical) {
    if (measure(vTop, windowEnd + 1) > budget) break
    windowEnd += 1
  }
  // Try to extend upward too if there's room.
  while (vTop > 0) {
    if (measure(vTop - 1, windowEnd) > budget) break
    vTop -= 1
  }
  return { vTop, windowEnd }
}

/**
 * Build the scroll indicator when content is hidden above the viewport.
 *
 * The indicator carries the active mode's prompt prefix (e.g. `❯ ` in
 * default mode, `ASK ❯ ` in ASK) BEFORE the dashes+label. This is the
 * only place the user can read off the mode while the buffer is
 * scrolled: visible content rows below the indicator render with the
 * continuation prompt (two spaces) and carry no mode info.
 *
 * The prompt comes pre-styled (its own SGR open/close). The indicator
 * suffix uses the shared dim wrapper. The caller reads `cols` fresh from the
 * output on every repaint, so a resize recomputes the dash run.
 */
export function scrollIndicator(
  renderer: EditorRenderer,
  hidden: number,
  cols: number | undefined,
): string {
  const w = cols ?? 0
  const label = `^ ${hidden} more line${hidden === 1 ? "" : "s"}`
  const prompt = renderer.getPrompt()
  const promptW = renderer.getPromptDisplayWidth()
  const labelW = label.length // pure ASCII; bytes == display cells
  // Three forms, picked by available width (preferring mode visibility):
  //   1. `<prompt><dashes> <label>` when room for ≥1 dash + spacing.
  //      Fixed cells = promptW + 1 (dash) + 1 (space) + labelW = promptW + labelW + 2.
  //      Pad 1 trailing cell so the row never wraps at exact width.
  //   2. `<prompt><label>` when prompt + label fit but no dash room.
  //      The prompt's trailing space already separates it from the `^`.
  //   3. ` <label>` bare fallback when even the prompt doesn't fit.
  //      Same shape as the pre-mode-aware indicator - graceful degrade.
  if (w >= promptW + labelW + 3) {
    const dashes = w - promptW - labelW - 2
    return `${prompt}${c.dim(`${"\u2500".repeat(dashes)} ${label}`)}`
  }
  if (w >= promptW + labelW) return `${prompt}${c.dim(label)}`
  return c.dim(` ${label}`)
}
