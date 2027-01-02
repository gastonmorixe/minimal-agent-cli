/**
 * Draws the rewind panel: the title, the list, the strip and the key row.
 *
 * The plugin owns each string. This module owns the cells: widths, cuts,
 * colors, the band, and the window around the selected row.
 *
 * Each row is a list of runs (plain text and its color). Only `paintRow` makes
 * the final text, and it cuts there. So no row can be wider than the panel.
 *
 * @module ui/rewind-panel-view
 */
import { effectiveDisplayWidth as width } from "../terminal/nerd-glyph-width.ts"
import { ANSI_CODES, type AnsiWrapper, bgRgb, ansiStyle as c } from "../terminal-kit/ansi.ts"
import { resolveHelpColor } from "./help/policy.ts"
import { clip, sanitizePickerText } from "./picker-view.ts"
import type { RewindPanelView, RewindRow, StripRow, TextPart } from "./rewind-panel-types.ts"

/** Plain text with one color. */
interface Run {
  text: string
  paint?: AnsiWrapper
}

const MAX_CELLS = 100
const LABEL_CELLS = 11
const ACTION_CELLS = 18
/** A cut text with fewer cells than this says nothing, so it goes away whole. */
const MIN_TAIL = 12
const MIN_QUESTION = 6
const SEPARATOR = " · "
const BAND = bgRgb(55, 45, 85)

const same: AnsiWrapper = (text) => text
const COLORS = {
  color: true,
  rail: "┊",
  mark: "▌",
  dim: c.dim,
  violet: c.violet,
  gold: c.gold,
  sky: c.sky,
  red: c.red,
  bright: c.boldBrightWhite,
  head: (text: string) => c.bold(c.violet(text)),
}
type Theme = typeof COLORS
const PLAIN: Theme = {
  color: false,
  rail: " ",
  mark: ">",
  dim: same,
  violet: same,
  gold: same,
  sky: same,
  red: same,
  bright: same,
  head: same,
}

const padTo = (text: string, cells: number): string =>
  text + " ".repeat(Math.max(0, cells - width(text)))
const padLeft = (text: string, cells: number): string =>
  " ".repeat(Math.max(0, cells - width(text))) + text
const cellsOf = (runs: readonly Run[]): number =>
  runs.reduce((sum, run) => sum + width(run.text), 0)

function layoutOf(columns: number, terminalRows: number) {
  const free = Number.isFinite(columns) ? Math.floor(columns) - 1 : 0
  const short = terminalRows < 20
  return {
    cells: Math.max(0, Math.min(free, MAX_CELLS)),
    narrow: columns < 60,
    short,
    listRows: short ? 3 : 5,
    stripRows: short ? 4 : 5,
  }
}

/** Clean one piece of a text. A space at an edge stays, because the next piece follows it. */
export function sanitizeTextPart(text: string): string {
  const core = sanitizePickerText(text)
  if (!core) return /\s/u.test(text) ? " " : ""
  return `${/^\s/u.test(text) ? " " : ""}${core}${/\s$/u.test(text) ? " " : ""}`
}

/** Cut the runs to `cells`, with one `…` at the cut. */
function clipRuns(runs: readonly Run[], cells: number): Run[] {
  if (cellsOf(runs) <= cells) return [...runs]
  const shown: Run[] = []
  let left = cells
  for (const run of runs) {
    const size = width(run.text)
    if (size >= left) {
      // More text follows, so the last cell must be the `…`. The space forces the cut.
      shown.push({ ...run, text: clip(`${run.text} `, left) })
      break
    }
    shown.push(run)
    left -= size
  }
  return shown
}

function paintRow(runs: readonly Run[], cells: number): string {
  return clipRuns(runs, cells)
    .filter((run) => run.text)
    .map((run) => (run.paint ?? same)(run.text))
    .join("")
}

/** Put the separator between groups of runs. */
function joinRuns(groups: readonly (readonly Run[])[], separator: Run): Run[] {
  return groups.flatMap((group, index) => (index ? [separator, ...group] : [...group]))
}

/** Color the state mark at the start of a text. The word next to it keeps the base color. */
function markRuns(text: string, t: Theme, base?: AnsiWrapper): Run[] {
  const mark = /^[●⧗]/u.exec(text)?.[0]
  if (!mark) return [{ text, paint: base }]
  return [
    { text: mark, paint: mark === "●" ? t.sky : t.violet },
    { text: text.slice(mark.length), paint: base },
  ]
}

// Title

/** `cap` is the text width of a list row, so a prompt is cut at the same place in both. */
function titleTail(raw: string | undefined, free: number, cap: number): string {
  const tail = sanitizePickerText(raw ?? "")
  const room = Math.min(free, cap)
  if (width(tail) <= room) return tail
  return room >= MIN_TAIL && width(tail) >= MIN_TAIL ? clip(tail, room) : ""
}

function titleSegment(text: string, t: Theme): Run[] {
  if (text === "edited") return [{ text, paint: t.gold }]
  return text
    .split(/(▏)/u)
    .flatMap((piece) =>
      piece === "▏" ? [{ text: piece, paint: t.violet }] : markRuns(piece, t, t.dim),
    )
}

function titleRuns(view: RewindPanelView, cells: number, narrow: boolean, t: Theme): Run[] {
  const text = sanitizePickerText(view.title.text)
  const free = cells - width(text) - width(SEPARATOR)
  const tail = titleTail(view.title.tail, free, cells - (narrow ? 13 : 31))
  const separator: Run = { text: SEPARATOR, paint: t.dim }
  const end: Run[] = tail ? [separator, ...titleSegment(tail, t)] : []
  const { tone } = view.title
  if (tone !== "normal") return [{ text, paint: tone === "error" ? t.red : t.gold }, ...end]
  const head = /^(?:↶ )?\S*/u.exec(text)?.[0] ?? ""
  const facts = text.slice(head.length).split(SEPARATOR)
  return [
    { text: head, paint: t.head },
    ...joinRuns(
      facts.map((fact) => titleSegment(fact, t)),
      separator,
    ),
    ...end,
  ]
}

// List

/** The first visible row. 1 row of context stays above and below the selection. */
function windowStart(selected: number, total: number, size: number): number {
  return Math.max(0, Math.min(selected + 2 - size, total - size))
}

/** Mark, number in 3 cells, and the time when the terminal is wide enough. */
function leadRuns(mark: Run, number: Run, time: string, narrow: boolean, t: Theme): Run[] {
  const when = narrow ? "" : `${padTo(sanitizePickerText(time), 5)}  `
  return [
    mark,
    { text: " " },
    { ...number, text: padLeft(number.text, 3) },
    { text: "  " },
    { text: when, paint: t.dim },
  ]
}

function partRuns(parts: readonly TextPart[], t: Theme, base?: AnsiWrapper): Run[] {
  const tones = { chip: t.violet, chipLost: t.gold }
  return parts.map((part) => ({
    text: sanitizeTextPart(part.text),
    paint: part.tone ? tones[part.tone] : base,
  }))
}

type PromptRow = Extract<RewindRow, { kind: "prompt" }>

/** The tool count in 9 cells, then `+N` in 4 cells. `edited` takes the place of the count. */
function metaRuns(row: PromptRow, narrow: boolean, t: Theme): Run[] {
  const edited: Run = { text: padLeft("edited", narrow ? 0 : 9), paint: t.gold }
  const plus: Run = { text: padLeft(row.plus ? `+${row.plus}` : "", 4), paint: t.dim }
  if (narrow) return [{ text: "  " }, row.edited ? edited : plus]
  const count = row.tools === undefined ? "" : `${row.tools} ${row.tools === 1 ? "tool" : "tools"}`
  const tools: Run = { text: padLeft(count, 9), paint: t.dim }
  return [{ text: "  " }, row.edited ? edited : tools, { text: "  " }, plus]
}

function promptRuns(
  row: PromptRow,
  lead: Run[],
  cells: number,
  narrow: boolean,
  t: Theme,
  base?: AnsiWrapper,
): Run[] {
  const meta = metaRuns(row, narrow, t)
  const room = Math.max(0, cells - cellsOf(lead) - cellsOf(meta))
  const text = clipRuns(partRuns(row.parts, t, base), room)
  return [...lead, ...text, { text: " ".repeat(Math.max(0, room - cellsOf(text))) }, ...meta]
}

/** Drop whole parts from the right. Under 60 columns only the first 2 stay. */
function removedText(raw: string, room: number, narrow: boolean): string {
  const parts = sanitizePickerText(raw)
    .split(SEPARATOR)
    .slice(0, narrow ? 2 : undefined)
  while (parts.length > 1 && width(parts.join(SEPARATOR)) > room) parts.pop()
  return parts.join(SEPARATOR)
}

function itemRuns(
  row: RewindRow,
  active: boolean,
  cells: number,
  narrow: boolean,
  t: Theme,
): Run[] {
  const mark: Run = active ? { text: t.mark, paint: t.violet } : { text: t.rail, paint: t.dim }
  const quiet = active ? t.bright : t.dim
  const lead = (time: string, number: Run = { text: "" }) => leadRuns(mark, number, time, narrow, t)
  switch (row.kind) {
    case "prompt": {
      const number: Run = { text: String(row.number), paint: t.dim }
      const base = active ? t.bright : undefined
      return promptRuns(row, lead(row.time, number), cells, narrow, t, base)
    }
    case "removed": {
      const start = lead(row.time, { text: "↶", paint: t.violet })
      return [
        ...start,
        { text: removedText(row.text, cells - cellsOf(start), narrow), paint: quiet },
      ]
    }
    case "older":
      return [...lead(""), { text: sanitizePickerText(row.text), paint: quiet }]
    case "other": {
      const text = `${padTo(row.origin, 5)}  ${sanitizePickerText(row.text)}`
      return [...lead(row.time), { text, paint: quiet }]
    }
    case "compaction":
      return [...lead(row.time), { text: "context compacted", paint: t.dim }]
    case "action": {
      const label = padTo(sanitizePickerText(row.label), ACTION_CELLS)
      const hint = sanitizePickerText(row.hint)
      return [
        mark,
        { text: " " },
        { text: label, paint: active ? t.bright : undefined },
        { text: hint, paint: quiet },
      ]
    }
    case "message":
      return [mark, { text: " " }, { text: sanitizePickerText(row.text), paint: quiet }]
    default:
      return row satisfies never
  }
}

function listLines(
  view: RewindPanelView,
  size: number,
  cells: number,
  narrow: boolean,
  t: Theme,
): string[] {
  const rows = view.rows ?? []
  const start = windowStart(view.selected ?? 0, rows.length, size)
  return rows.slice(start, start + size).map((row, index) => {
    const active = start + index === view.selected
    const line = paintRow(itemRuns(row, active, cells, narrow, t), cells)
    if (!active || !t.color) return line
    return BAND + padTo(line, cells) + ANSI_CODES.BG_RESET
  })
}

// Strip

type StripPart = StripRow["parts"][number]

const partsWidth = (parts: readonly StripPart[]): number =>
  width(parts.map((part) => part.text).join(SEPARATOR))

/** Drop whole parts until the row fits: the tool calls first (RW-026), then from the right. */
function dropParts(parts: readonly StripPart[], room: number): StripPart[] {
  const left = [...parts]
  while (left.length > 1 && partsWidth(left) > room) {
    const tools = left.findIndex((part) => !part.keep && /^\d+ tool calls?$/u.test(part.text))
    const index = tools < 0 ? left.findLastIndex((part) => !part.keep) : tools
    if (index < 0) break
    left.splice(index, 1)
  }
  return left
}

function stripPartRuns(part: StripPart, t: Theme): Run[] {
  const { text, tone } = part
  if (tone === "gold" || tone === "dim") return [{ text, paint: t[tone] }]
  // A running or queued part has color on its mark only.
  if (!tone || /^[●⧗]/u.test(text)) return markRuns(text, t)
  return [{ text, paint: t[tone] }]
}

/** With a label, also an empty one, the value starts at column 13. With none, at column 2. */
function stripRuns(row: StripRow, cells: number, t: Theme): Run[] {
  const parts = row.parts
    .map((part) => ({ ...part, text: sanitizePickerText(part.text) }))
    .filter((part) => part.text)
  const rail: Run = { text: t.rail, paint: t.dim }
  if (!parts.length && !row.label) return [rail]
  const label =
    row.label === undefined
      ? ""
      : padTo(clip(sanitizePickerText(row.label), LABEL_CELLS - 1), LABEL_CELLS)
  const lead: Run[] = [rail, { text: " " }, { text: label, paint: t[row.labelTone ?? "violet"] }]
  const shown = row.cut === "parts" ? dropParts(parts, cells - cellsOf(lead)) : parts
  const values = shown.map((part) => stripPartRuns(part, t))
  return [...lead, ...joinRuns(values, { text: SEPARATOR, paint: t.dim })]
}

/** The rows for this height. A view for a higher terminal loses row 4, not its warning. */
function stripRowsFor(strip: readonly StripRow[], size: number): readonly StripRow[] {
  if (strip.length <= size) return strip
  const last = strip[strip.length - 1]
  const warns = last.label === undefined && last.parts.length > 0
  return warns ? [...strip.slice(0, size - 1), last] : strip.slice(0, size)
}

// Key row

type Pair = RewindPanelView["keyRow"]["pairs"][number]

function sortedPairs(pairs: readonly Pair[]): Pair[] {
  const rank = ({ key }: Pair) => (/^enter$/iu.test(key) ? 0 : /^esc$/iu.test(key) ? 1 : 2)
  return pairs
    .map(({ key, verb }) => ({ key: sanitizePickerText(key), verb: sanitizePickerText(verb) }))
    .filter(({ key }) => key)
    .sort((a, b) => rank(a) - rank(b))
}

function pairsRuns(pairs: readonly Pair[], t: Theme): Run[] {
  const groups = pairs.map(({ key, verb }): Run[] => [
    { text: key, paint: t.violet },
    { text: verb && ` ${verb}`, paint: t.dim },
  ])
  return joinRuns(groups, { text: t.color ? SEPARATOR : "  ", paint: t.dim })
}

/** The pairs that fit, whole. When the first one does not fit, only its key shows. */
function fitPairs(pairs: readonly Pair[], room: number, t: Theme): Run[] {
  for (let count = pairs.length; count > 0; count--) {
    const runs = pairsRuns(pairs.slice(0, count), t)
    if (cellsOf(runs) <= room) return runs
  }
  return pairs.length ? [{ text: pairs[0].key, paint: t.violet }] : []
}

function keyRuns(view: RewindPanelView, cells: number, t: Theme): Run[] {
  const lead: Run[] = t.color ? [{ text: "╰", paint: t.dim }, { text: " " }] : []
  const busy = sanitizePickerText(view.keyRow.busy ?? "")
  if (busy) return [...lead, ...markRuns(busy, t)]
  const pairs = sortedPairs(view.keyRow.pairs)
  const room = cells - cellsOf(lead)
  const question = sanitizePickerText(view.keyRow.question ?? "")
  if (!question) return [...lead, ...fitPairs(pairs, room, t)]
  const gold = question.startsWith("⚠") ? t.gold : undefined
  if (!pairs.length) return [...lead, { text: question, paint: gold }]
  // The answer keys stay whole, so the question gives way to them.
  const all = pairsRuns(pairs, t)
  const answers = width(question) + 1 + cellsOf(all) <= room ? all : pairsRuns(pairs.slice(0, 2), t)
  const free = room - cellsOf(answers) - 1
  if (width(question) > free && free < MIN_QUESTION) return [...lead, ...fitPairs(pairs, room, t)]
  return [...lead, { text: clip(question, free), paint: gold ?? t.dim }, { text: " " }, ...answers]
}

// Panel

function fill(lines: string[], size: number, cells: number, t: Theme): string[] {
  const rail = paintRow([{ text: t.rail, paint: t.dim }], cells)
  return [...lines, ...Array.from({ length: Math.max(0, size - lines.length) }, () => rail)]
}

/**
 * The rows of the panel, for the full terminal size. The list has 12 rows, or
 * 9 under 20 terminal rows. The staged band has 7, 8 with a draft, or 6. A view
 * with no title, rows and strip ("waiting") has only the draft and the key row.
 */
export function renderRewindPanel(
  view: RewindPanelView,
  columns: number,
  terminalRows: number,
): string[] {
  const { cells, narrow, short, listRows, stripRows } = layoutOf(columns, terminalRows)
  if (!cells) return []
  const t = resolveHelpColor(process.env, true) ? COLORS : PLAIN
  const waiting = !view.rows && !view.strip.length && !sanitizePickerText(view.title.text)
  const lines: string[] = []
  if (!waiting) lines.push(paintRow(titleRuns(view, cells, narrow, t), cells))
  if (view.rows)
    lines.push(...fill(listLines(view, listRows, cells, narrow, t), listRows, cells, t))
  if (!waiting) {
    const strip = stripRowsFor(view.strip, stripRows)
    lines.push(
      ...fill(
        strip.map((row) => paintRow(stripRuns(row, cells, t), cells)),
        stripRows,
        cells,
        t,
      ),
    )
  }
  // The editor row shows the draft while the list is open. A short band has the word in `Stays`.
  if (view.draftRow && !view.rows && (waiting || !short)) {
    const draft: StripRow = {
      label: "Your draft",
      labelTone: "dim",
      parts: [{ text: view.draftRow, tone: "dim" }],
      cut: "ellipsis",
    }
    lines.push(paintRow(stripRuns(draft, cells, t), cells))
  }
  lines.push(paintRow(keyRuns(view, cells, t), cells))
  return lines
}

/** True when strip row 1 is cut inside a part, so the user can read a wrong count (RW-061). */
export function rewindEnterBlocked(
  view: RewindPanelView,
  columns: number,
  terminalRows: number,
): boolean {
  if (!view.guardsEnter) return false
  const { cells } = layoutOf(columns, terminalRows)
  if (!cells) return true
  const first = view.strip.at(0)
  return first !== undefined && cellsOf(stripRuns(first, cells, PLAIN)) > cells
}
