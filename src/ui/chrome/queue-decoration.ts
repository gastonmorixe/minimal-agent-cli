/**
 * Pure builder for the queued-message decoration block surfaced above
 * the editor prompt while an agent turn is in flight.
 *
 * Layout (n = queue.length):
 *
 * ```text
 * ⧗ queued · n             <- header: count as trailing badge
 * ┊ 1 ▸ first preview      <- item rows: position + ▸ + preview
 * ┊ 2 ▸ second preview
 * ╰ 3 ▸ third preview      <- last visible row uses ╰
 * ```
 *
 * Overflow (n exceeds QUEUE_MAX_VISIBLE_ITEMS):
 *
 * ```text
 * ⧗ queued · n
 * ┊ 1 ▸ first
 * … (rows 2..10) …
 * ╰ ... and (n-10) more    <- elision tail closes the block
 * ```
 *
 * Item numbering is 1-based. The header glyph `⧗` (U+29D7 BLACK HOURGLASS,
 * 1 cell, `Emoji=No`) shares column 0 with the structural `┊` / `╰` / `▌`
 * rail, and a single space separates the rail from column 2 (`queued`, item
 * ordinals, elision labels, and navigation hints) so every row aligns with
 * other live-area components without emoji-width guesswork. The header count
 * is placed as a trailing `· n` badge so its digit does NOT share a column
 * with the item ordinals below. The previous "n queued" form put the count
 * digit and the item digits in the same column, reading as a confusing
 * vertical strip (e.g. "2 / 1 / 2" for a two-item queue).
 *
 * Each preview is whitespace-collapsed and display-width-truncated to
 * QUEUE_PREVIEW_W cells, with a `(+Nch)` hint when cut.
 *
 * Returns [] when queue is empty. Pure: no I/O, no closure state.
 * Callers paint the result via `editor.setDecorationLines(...)`.
 *
 * Lifted out of `runReplLiveArea` in agent.ts (May 2026) so unit tests
 * can assert exact bytes — see queue-decoration.test.ts. Closes the
 * "Bug 4: zero coverage for renderDecoration" entry in
 * work/TODO-queue-bugs.md.
 *
 * Selection / navigation mode (June 2026)
 * ---------------------------------------
 * When the user presses ↑ at an empty prompt with more than one queued item, the
 * REPL enters a transient "queue navigation" mode: one row is selected
 * (highlighted with a full-width background bar) and a footer hint row
 * teaches the d / x / k / esc actions. Pass `opts.selectedIndex` to
 * render that state; pass `opts.cols` so the highlight bar spans the
 * full terminal width. With `selectedIndex == null` (the default) the
 * builder renders the plain, non-interactive block exactly as before
 * (byte-for-byte) so a turn that merely has a queue looks unchanged.
 */

import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { ANSI_CODES, bgRgb, ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { truncHint } from "../style/truncate-hint.ts"

/**
 * Cap on item rows before eliding into a "... and N more" tail. Bumped
 * from 3 → 10 (Bug 19283): deep queues stay readable inline without
 * forcing the user to wait for a tool-boundary drain to see what they
 * typed three submits ago. With cap=10 the worst-case decoration block
 * is 12 rows tall (header + 10 items + elision tail) — fits comfortably
 * in any terminal taller than ~20 rows alongside the prompt.
 */
export const QUEUE_MAX_VISIBLE_ITEMS = 10

/** Display-width cap on a single preview row. */
export const QUEUE_PREVIEW_W = 70

/**
 * Header glyph for the queued-message decoration block. U+29D7 BLACK
 * HOURGLASS — 1 cell wide, `Emoji=No` (renders as a monochrome glyph in
 * violet rather than a 2-cell color emoji).
 */
export const QUEUE_HEADER_GLYPH = "⧗"

/**
 * Glyph between the queue position and the preview text. U+25B8 BLACK
 * RIGHT-POINTING SMALL TRIANGLE — 1 cell wide in the codebase's
 * `displayWidth` model, dim-rendered (no accent color).
 */
export const QUEUE_ITEM_SEPARATOR = "▸"

/**
 * The first character of a band line that is a warning. U+26A0 WARNING SIGN,
 * with no variation selector: the warning glyph of product strings.
 */
export const QUEUE_BAND_WARN_GLYPH = "\u26A0"

/**
 * Background fill for the selected row in navigation mode. A dark violet
 * `rgb(55, 45, 85)` so the row reads as a contiguous highlighted bar that
 * belongs to the same violet family as the header, without washing out
 * the foreground text. Closed with `\x1b[49m` (background-only reset) so
 * any foreground SGR inside the row is unaffected.
 */
const SEL_BG_OPEN = bgRgb(55, 45, 85)
const SEL_BG_CLOSE = ANSI_CODES.BG_RESET

const dim = c.dim
const faintWhite = c.faintWhite
const violet = c.violet
const dimViolet = c.dimViolet
const brightViolet = c.violet
const selectedText = c.boldBrightWhite

/**
 * Left-edge marker glyph for the selected row (U+258C LEFT HALF BLOCK,
 * 1 cell wide). Replaces the structural `┊` / `╰` so the eye lands on
 * the selection instantly.
 */
const QUEUE_SELECTED_MARKER = "▌"

/**
 * Build the per-row preview text from a single queue entry: whitespace
 * collapsed, then display-width-aware truncation with a `(+Nch)` hint.
 */
function buildPreview(entry: string, display?: (text: string) => string): string {
  // Bound chip lookup and width work on every repaint. Leave room for refs
  // and whitespace, but never send half a surrogate pair to the mapper.
  const limit = 4096
  const clipped = entry.length > limit
  const prefix = clipped ? entry.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : entry
  const shown = display ? display(prefix) : prefix
  const oneLine = shown.replace(/\s+/g, " ").trim()
  // The unseen tail can contain chips or whitespace. Its display count is unknown.
  if (clipped) return `${truncateDisplayWidth(oneLine, QUEUE_PREVIEW_W, "")}...`
  if (displayWidth(oneLine) <= QUEUE_PREVIEW_W) return oneLine
  const truncated = truncateDisplayWidth(oneLine, QUEUE_PREVIEW_W, "")
  // Code-point count (matches user mental model of "characters", not cells).
  // eslint-disable-next-line typescript-eslint/no-misused-spread
  const cpCut = [...oneLine].length - [...truncated].length
  return `${truncated}${truncHint(cpCut, "ch")}`
}

type QueueEntry =
  | string
  | {
      text: string
      schedule?: {
        id: string
        instanceKey: string
        delivery: "latest" | "all"
        triggeredAt: number
        firstQueuedAt?: number
        coalescedCount?: number
      }
    }

function rowPreview(
  entry: QueueEntry,
  num: number,
  cols?: number,
  display?: (text: string) => string,
): string {
  const { text, schedule } = typeof entry === "string" ? { text: entry } : entry
  const preview = buildPreview(text, display)
  const width = Math.max(0, (cols ?? Infinity) - displayWidth(`┊ ${num} ▸ `))
  if (!schedule) return truncateDisplayWidth(preview, width, "…")

  const total = 1 + (schedule.coalescedCount ?? 0)
  const id = schedule.id.replace(/\s+/g, " ").trim()
  const time = new Date(schedule.triggeredAt).toTimeString().slice(0, 5)
  const triggers = `${total} ${total === 1 ? "trigger" : "triggers"}`
  const long = `${id} pending: ${triggers}, latest ${time}`
  const suffix = ` x${total}`
  if (width <= suffix.length) return truncateDisplayWidth(suffix.trim(), width, "")
  const label =
    displayWidth(long) + 8 <= width
      ? long
      : truncateDisplayWidth(id, width - suffix.length, "…") + suffix
  const remaining = width - displayWidth(label) - 3
  if (!preview || remaining < 2) return label
  return `${label} · ${truncateDisplayWidth(preview, remaining, "…")}`
}

/** The violet `⧗ queued · N` header row, shared by both render paths. */
function buildHeader(count: number): string {
  // Header: violet `⧗ queued` (full color, no dim) + faint `· N` badge.
  // The count is intentionally dim so it reads as a trailing metadata
  // badge rather than competing with the label for attention.
  return `${violet(QUEUE_HEADER_GLYPH)} ${violet("queued")} ${faintWhite(`· ${count}`)}`
}

/**
 * Plain-block header + a faint `↑ edit` affordance so the user discovers
 * the queue is interactive (↑ dequeues / opens the selection overlay).
 * The nav block omits this : its dedicated hint row already lists every
 * action, so repeating "↑ edit" there would be noise.
 */
function buildPlainHeader(count: number): string {
  return `${buildHeader(count)}${dim("  ·  ↑ edit")}`
}

/**
 * One non-selected item row. `glyph` is the structural `┊` (open) or
 * `╰` (closing). Hierarchy: dim glyph, dim-violet number, dim ▸, faint
 * preview — readable enough to re-scan without the block reading as
 * "fainted out".
 */
function buildItemRow(num: number, preview: string, glyph: "┊" | "╰"): string {
  return `${dim(glyph)} ${dimViolet(`${num}`)} ${dim(QUEUE_ITEM_SEPARATOR)} ${faintWhite(preview)}`
}

/**
 * The selected item row: a full-width violet bar. When `cols` is known
 * the row is right-padded (inside the background) so the highlight spans
 * the whole terminal; otherwise only the content carries the bar. The
 * marker (`▌`) + number render in bright violet and the preview in bold
 * near-white so the selection is unmistakable.
 */
function buildSelectedRow(num: number, preview: string, cols?: number): string {
  const plain = `${QUEUE_SELECTED_MARKER} ${num} ${QUEUE_ITEM_SEPARATOR} ${preview}`
  const styled = `${brightViolet(QUEUE_SELECTED_MARKER)} ${brightViolet(`${num}`)} ${dim(
    QUEUE_ITEM_SEPARATOR,
  )} ${selectedText(preview)}`
  const plainW = displayWidth(plain)
  const pad = cols && cols > plainW ? " ".repeat(cols - plainW) : ""
  return `${SEL_BG_OPEN}${styled}${pad}${SEL_BG_CLOSE}`
}

/**
 * Footer hint row shown only in navigation mode. Teaches the action
 * keys: violet key-caps, dim labels, dim `·` separators. Carries the
 * closing `╰` so it visually terminates the block.
 */
function buildHintRows(scheduled: boolean, cols = Infinity): string[] {
  const discard = cols >= 24 ? "discard pending only" : "discard pending"
  const pairs: Array<[string, string]> = [
    ["↑↓", "select"],
    ["d", "dequeue"],
    ["x", scheduled ? discard : "remove"],
    ["k", "dequeue all"],
    ["esc", "cancel"],
  ]
  const rows: string[] = []
  let line = ""
  let width = 2
  for (const [key, label] of pairs) {
    const size = displayWidth(`${key} ${label}`)
    if (line && width + 3 + size > cols) {
      rows.push(`${dim("┊")} ${line}`)
      line = ""
      width = 2
    }
    width += size + (line ? 3 : 0)
    line += `${line ? dim(" · ") : ""}${violet(key)} ${dim(label)}`
  }
  if (scheduled) {
    rows.push(`${dim("┊")} ${line}`)
    line = dim("Timer unchanged")
  }
  return [...rows, `${dim("╰")} ${line}`]
}

/** Build the plain (non-interactive) block, with the `↑ edit` affordance. */
function buildPlainBlock(
  queue: readonly QueueEntry[],
  cols?: number,
  display?: (text: string) => string,
): string[] {
  const count = queue.length
  const compact = cols && cols < displayWidth(`⧗ queued · ${count}  ·  ↑ edit`)
  const lines = [compact ? `${buildHeader(count)}${dim(" ↑")}` : buildPlainHeader(count)]
  const visibleCount = Math.min(QUEUE_MAX_VISIBLE_ITEMS, count)
  const hasOverflow = count > QUEUE_MAX_VISIBLE_ITEMS
  for (let i = 0; i < visibleCount; i++) {
    const preview = rowPreview(queue[i], i + 1, cols, display)
    // Closing curve `╰` on the LAST visible row IFF no overflow tail
    // is appended below. With overflow, every item row stays `┊` and
    // the overflow tail carries `╰` instead.
    const isClosingRow = i === visibleCount - 1 && !hasOverflow
    lines.push(buildItemRow(i + 1, preview, isClosingRow ? "╰" : "┊"))
  }
  if (hasOverflow) {
    const remaining = count - QUEUE_MAX_VISIBLE_ITEMS
    lines.push(`${dim("╰")} ${faintWhite(`... and ${remaining} more`)}`)
  }
  return lines
}

/**
 * Build the navigation block: a scroll window that always keeps the
 * selected row visible, the selected row rendered as a highlighted bar,
 * `↑ N more` / `↓ N more` elision rows when the window is clipped, and a
 * trailing hint row. Every item row uses `┊` (the hint row carries the
 * closing `╰`).
 */
function buildNavBlock(
  queue: readonly QueueEntry[],
  selectedIndex: number,
  cols?: number,
  display?: (text: string) => string,
): string[] {
  const count = queue.length
  const sel = Math.max(0, Math.min(count - 1, selectedIndex))
  const lines: string[] = [buildHeader(count)]

  // Window of up to QUEUE_MAX_VISIBLE_ITEMS rows that contains `sel`.
  // Centered-ish on the selection so navigating a deep queue scrolls
  // smoothly instead of jumping a page at a time.
  let start = 0
  if (count > QUEUE_MAX_VISIBLE_ITEMS) {
    start = sel - Math.floor(QUEUE_MAX_VISIBLE_ITEMS / 2)
    start = Math.max(0, Math.min(start, count - QUEUE_MAX_VISIBLE_ITEMS))
  }
  const end = Math.min(count, start + QUEUE_MAX_VISIBLE_ITEMS)

  if (start > 0) {
    lines.push(`${dim("┊")} ${faintWhite(`↑ ${start} more`)}`)
  }
  for (let i = start; i < end; i++) {
    const preview = rowPreview(queue[i], i + 1, cols, display)
    if (i === sel) {
      lines.push(buildSelectedRow(i + 1, preview, cols))
    } else {
      lines.push(buildItemRow(i + 1, preview, "┊"))
    }
  }
  if (end < count) {
    lines.push(`${dim("┊")} ${faintWhite(`↓ ${count - end} more`)}`)
  }
  const selected = queue[sel]
  lines.push(...buildHintRows(typeof selected !== "string" && !!selected.schedule, cols))
  return lines
}

/**
 * Build the decoration lines (header + item rows + optional overflow
 * tail). With `opts.selectedIndex` set, renders the interactive
 * navigation variant (selection bar + action hint) instead.
 *
 * `opts.display` (optional) maps each raw queue text to the text the user
 * sees, for example a paste ref to its chip label. It runs before the
 * whitespace collapse and the width cut, and must give plain text. The
 * queue keeps the raw text.
 *
 * `opts.band` (optional) is one status line about the full queue: the text of
 * a hold (`2 typed prompts held until your next prompt`) or of a stale
 * session. It is the first line of the block, before the header, in both
 * render paths. A text that is wider than `cols` takes more than one line.
 * With no `band`, or an empty one, the block is the same as before, byte for
 * byte.
 */
export function buildQueueDecorationLines(
  queue: readonly QueueEntry[],
  opts: {
    selectedIndex?: number | null
    cols?: number
    display?: (text: string) => string
    band?: string | null
  } = {},
): string[] {
  if (queue.length === 0) return []
  const selectedIndex = opts.selectedIndex ?? null
  const block =
    selectedIndex === null
      ? buildPlainBlock(queue, opts.cols, opts.display)
      : buildNavBlock(queue, selectedIndex, opts.cols, opts.display)
  const band = buildBandLines(opts.band, opts.cols)
  return band.length === 0 ? block : [...band, ...block]
}

/**
 * The status line of the full queue, or [] for no text. A text that starts
 * with the warning glyph is a warning (yellow). Each other text is violet, as
 * the header. The text is one line when it fits in `cols`. A longer text goes
 * to the next line at a word end, because no word of it can go away (the hold
 * text must always say `held until your next prompt`).
 */
function buildBandLines(band: string | null | undefined, cols?: number): string[] {
  const text = (band ?? "").replace(/\s+/g, " ").trim()
  if (!text) return []
  const paint = text.startsWith(QUEUE_BAND_WARN_GLYPH) ? c.yellow : violet
  if (!cols || displayWidth(text) <= cols) return [paint(text)]
  const rows: string[] = []
  let row = ""
  for (const word of text.split(" ")) {
    // A word that is wider than the row is the one thing that is cut.
    const piece = truncateDisplayWidth(word, cols, "…")
    if (row && displayWidth(`${row} ${piece}`) > cols) {
      rows.push(row)
      row = piece
    } else {
      row = row ? `${row} ${piece}` : piece
    }
  }
  if (row) rows.push(row)
  return rows.map((line) => paint(line))
}
