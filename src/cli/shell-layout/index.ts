/**
 * Shell command layout engine for the Bash tool header.
 *
 * It lays out a command by shell structure inside a width, and drops no
 * character of the command.
 *
 * @module cli/shell-layout
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { Printer, type ShellLayoutRow, wrapRaw } from "./layout"
import { parseShell } from "./tree"

export type { ShellLayoutRow } from "./layout"
/** Re-export of the cell width function that the layout uses. */
export { displayWidth }

/** Options for {@link layoutShell}. */
export type ShellLayoutOptions = {
  /** Most rows to return. The overflow collapses into one `… +N lines` row. Default 200. */
  maxRows?: number
}

const DEFAULT_MAX_ROWS = 200
const MIN_WIDTH = 8

const strip = (s: string): string => s.replace(/\s+/g, "")

/** The non-whitespace text of rows, with the mark ranges removed. */
export function rowsContent(rows: ShellLayoutRow[]): string {
  let out = ""
  for (const r of rows) {
    let k = 0
    for (const m of r.marks ?? []) {
      out += strip(r.text.slice(k, m.start))
      k = m.end
    }
    out += strip(r.text.slice(k))
  }
  return out
}

function capRows(rows: ShellLayoutRow[], max: number): ShellLayoutRow[] {
  if (rows.length <= max) return rows
  const keep = Math.max(0, max - 1)
  return [...rows.slice(0, keep), { text: `… +${rows.length - keep} lines` }]
}

/**
 * Lay out a shell command in rows of at most `width` cells.
 *
 * @param command - The command text.
 * @param width - The row width in terminal cells.
 * @param opts - Layout options.
 * @returns The rows. Row 0 is the header row. It never throws.
 *
 * @example
 * ```ts
 * layoutShell("cd /a && ls", 100) // [{ text: "cd /a && ls", spans: [...] }]
 * ```
 */
export function layoutShell(
  command: string,
  width: number,
  opts?: ShellLayoutOptions,
): ShellLayoutRow[] {
  const w = Math.max(MIN_WIDTH, Math.floor(width))
  const max = Math.max(1, opts?.maxRows ?? DEFAULT_MAX_ROWS)
  let rows: ShellLayoutRow[]
  try {
    const { root, hl } = parseShell(command)
    const p = new Printer(w, command, hl)
    p.newRow(0)
    p.list(root, 0)
    rows = p.end()
    if (rowsContent(rows) !== strip(command) || rows.some((r) => displayWidth(r.text) > w))
      rows = wrapRaw(command, w)
  } catch {
    rows = wrapRaw(command, w)
  }
  return capRows(rows, max)
}
