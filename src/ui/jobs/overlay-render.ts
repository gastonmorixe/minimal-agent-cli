/**
 * Render of the `/jobs` overlay (state: `overlay.ts`). Pure: the lines depend
 * only on the state, the width and the height.
 *
 * ```text
 *  Jobs (2 running, 3 finished)              ↑↓ select · s stop · S stop all · esc close
 *  › j8  Bash   npm test             running   1m12s   deadline 8m48s
 *    j7  Grep   TODO in .            running     41s
 *    j6  Bash   bun run build        done      3m02s   delivered
 *    j5  Fetch  https://example.com  failed       4s   delivered
 *    j4  Bash   sleep 999            lost       ...    delivered (harness stopped)
 * ```
 *
 * Every line is at most `columns - 1` cells wide. When the terminal is
 * narrow, columns drop in this order: the note, the tool, the long status
 * word, the title. When the list is taller than the room, a window of rows
 * scrolls with the selection and `↑ N more` / `↓ N more` rows count the rest.
 * There is no output view: the model reads the logs.
 *
 * @module ui/jobs/overlay-render
 */

import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { ANSI_CODES, bgRgb, ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { fitDisplayWidth, padEndDisplay, padStartDisplay } from "../format/text.ts"
import { formatDuration } from "../format/time.ts"
import {
  cleanFit,
  cleanText,
  formatJobTime,
  isJobActive,
  rowBudget,
  shortStatusLabel,
  statusLabel,
  statusStyle,
} from "./labels.ts"
import { activeJobs, type JobsOverlayState, selectedJob } from "./overlay.ts"
import type { JobRowView } from "./types.ts"

/** Marker of the selected row. One cell. */
export const SELECTED_MARKER = "›"

/**
 * Background of the selected row: the same dark violet as the selected row of
 * the queue overlay, so the two overlays look alike.
 */
const SEL_BG_OPEN = bgRgb(55, 45, 85)

/** Cells before the first column: a space, the marker slot, a space. */
const LEAD = 3
const GAP = 2

const ID_MAX = 8
const TOOL_MAX = 10
const TIME_MAX = 8
const NOTE_MAX = 30

/** The title keeps at least this many cells (or its own width) in a roomy tier. */
const MIN_TITLE = 10

/** What {@link renderJobsOverlay} needs. */
export interface JobsOverlayRenderInput {
  /** Terminal width. Every line is at most `columns - 1` cells wide. */
  columns: number
  /** Terminal height available to the overlay. Leave out for no limit. */
  rows?: number
}

/** Plain pairs of a key and its label. */
type Hint = readonly [key: string, label: string]

/** Plain text of hints, `key label · key label`. */
function hintText(hints: readonly Hint[]): string {
  return hints.map(([key, label]) => (label ? `${key} ${label}` : key)).join(" · ")
}

/** Styled hints: violet keys, dim labels and dots. */
function hintStyled(hints: readonly Hint[]): string {
  return hints
    .map(([key, label]) => (label ? `${c.violet(key)} ${c.dim(label)}` : c.violet(key)))
    .join(c.dim(" · "))
}

/** The hint forms, widest first, for what the selection and the list allow. */
function hintForms(state: JobsOverlayState): Hint[][] {
  const canStop =
    selectedJob(state) !== undefined && isJobActive(selectedJob(state)?.status ?? "done")
  const canStopAll = activeJobs(state).length > 0
  const pick = (move: Hint, stop: Hint, all: Hint, esc: Hint): Hint[] => [
    ...(state.rows.length > 1 ? [move] : []),
    ...(canStop ? [stop] : []),
    ...(canStopAll ? [all] : []),
    esc,
  ]
  return [
    pick(["↑↓", "select"], ["s", "stop"], ["S", "stop all"], ["esc", "close"]),
    pick(["↑↓", ""], ["s", "stop"], ["S", "all"], ["esc", "close"]),
    [["esc", "close"]],
    [["esc", ""]],
  ]
}

/** The count text of the header: `2 running, 3 finished`, or `none`. */
function countsText(rows: readonly JobRowView[], short: boolean): string {
  if (rows.length === 0) return "none"
  const running = rows.filter((job) => job.status === "running").length
  const queued = rows.filter((job) => job.status === "queued").length
  const finished = rows.length - running - queued
  const parts = [`${running} ${short ? "run" : "running"}`]
  if (queued > 0) parts.push(`${queued} ${short ? "wait" : "queued"}`)
  parts.push(`${finished} ${short ? "done" : "finished"}`)
  return parts.join(", ")
}

/** A header form: plain text for the width, styled text for the paint. */
interface HeaderForm {
  plain: string
  styled: string
}

/**
 * The header forms, widest first: ` Jobs (2 running, 3 finished)`, then
 * ` Jobs (2 run, 3 done)`, then ` Jobs`.
 */
function headerForms(state: JobsOverlayState): HeaderForm[] {
  const make = (counts: string): HeaderForm =>
    counts
      ? { plain: ` Jobs (${counts})`, styled: ` ${c.violet("Jobs")} ${c.dim(`(${counts})`)}` }
      : { plain: " Jobs", styled: ` ${c.violet("Jobs")}` }
  return [make(countsText(state.rows, false)), make(countsText(state.rows, true)), make("")]
}

/** Question of a prompt, cut to `room` cells: the title goes first, then the tool. */
function questionFor(job: JobRowView, room: number): string {
  const lead = `Stop ${cleanText(job.id)}`
  const withTool = `${lead} ${cleanFit(job.tool, TOOL_MAX)}`
  const title = cleanText(job.title)
  const full = title ? `${withTool} ${title}?` : `${withTool}?`
  if (displayWidth(full) <= room) return full
  const titleRoom = room - displayWidth(withTool) - 2
  if (title && titleRoom >= 4) return `${withTool} ${fitDisplayWidth(title, titleRoom)}?`
  return fitDisplayWidth(`${lead}?`, room)
}

/** The prompt line, plain and styled, or `null` when no prompt is open. */
function promptLine(
  state: JobsOverlayState,
  budget: number,
): { plain: string; styled: string } | null {
  const { confirm } = state
  if (confirm === null) return null
  const keyForms: Hint[][] =
    confirm.kind === "stop"
      ? [
          [
            ["y", "stop"],
            ["n", "cancel"],
          ],
          [
            ["y", ""],
            ["n", ""],
          ],
        ]
      : [
          [
            ["y", "stop all"],
            ["n", "cancel"],
          ],
          [
            ["y", ""],
            ["n", ""],
          ],
        ]
  const keys =
    keyForms.find((form) => displayWidth(` ${hintText(form)}`) + 3 < budget) ?? keyForms[1] ?? []
  const room = Math.max(1, budget - 1 - GAP - displayWidth(hintText(keys)))
  let question: string
  if (confirm.kind === "stop") {
    const job = state.rows.find((row) => row.id === confirm.id)
    question = job ? questionFor(job, room) : fitDisplayWidth(`Stop ${confirm.id}?`, room)
  } else {
    const n = activeJobs(state).length
    question = fitDisplayWidth(`Stop all ${n} ${n === 1 ? "job" : "jobs"}?`, room)
  }
  const plain = ` ${question}  ${hintText(keys)}`
  return { plain, styled: ` ${c.gold(question)}  ${hintStyled(keys)}` }
}

/**
 * The header and hint rows. The widest header that fits wins, and then the
 * widest hint: beside the header when it fits there, else on a second row.
 * With no room for a hint, the header stands alone.
 */
function chromeRows(state: JobsOverlayState, budget: number): string[] {
  const heads = headerForms(state)
  const fitHead = heads.find((head) => displayWidth(head.plain) <= budget)
  const head = fitHead ?? heads[heads.length - 1]
  const prompt = promptLine(state, budget)
  if (prompt !== null) return [truncateDisplayWidth(head?.styled ?? "", budget, ""), prompt.styled]
  const forms = hintForms(state)
  for (const h of heads) {
    if (displayWidth(h.plain) > budget) continue
    for (const form of forms) {
      const text = hintText(form)
      if (displayWidth(h.plain) + 2 + displayWidth(text) <= budget) {
        const gap = " ".repeat(Math.max(2, budget - displayWidth(h.plain) - displayWidth(text)))
        return [`${h.styled}${gap}${hintStyled(form)}`]
      }
      if (1 + displayWidth(text) <= budget) return [h.styled, ` ${hintStyled(form)}`]
    }
  }
  return [truncateDisplayWidth(head?.styled ?? "", budget, "")]
}

/** The column widths for the whole list, so they do not move while the list scrolls. */
interface Cols {
  id: number
  tool: number
  status: number
  shortStatus: number
  time: number
  note: number
  title: number
}

function timeOf(job: JobRowView): string {
  return job.status === "queued" ? "-" : formatJobTime(job)
}

/** The note of a row: the time left, or how the result was handled. */
export function noteOf(job: JobRowView): string {
  if (job.status === "running") {
    if (job.deadlineMs === undefined || !Number.isFinite(job.deadlineMs)) return ""
    return `deadline ${formatDuration(Math.max(0, job.deadlineMs - job.elapsedMs))}`
  }
  if (isJobActive(job.status)) return ""
  const handled =
    job.delivered === true ? "delivered" : job.delivered === false ? "not delivered" : ""
  const detail = cleanText(job.detail ?? "")
  if (job.status === "lost") {
    const why = `(${detail || "harness stopped"})`
    return handled ? `${handled} ${why}` : why
  }
  return [detail, handled].filter((part) => part !== "").join(" · ")
}

function measure(rows: readonly JobRowView[]): Cols {
  const widest = (texts: string[], cap: number): number =>
    Math.min(cap, Math.max(0, ...texts.map((text) => displayWidth(text))))
  return {
    id: widest(
      rows.map((job) => cleanText(job.id)),
      ID_MAX,
    ),
    tool: widest(
      rows.map((job) => cleanText(job.tool)),
      TOOL_MAX,
    ),
    status: widest(
      rows.map((job) => statusLabel(job.status)),
      9,
    ),
    shortStatus: widest(
      rows.map((job) => shortStatusLabel(job.status)),
      7,
    ),
    time: widest(rows.map(timeOf), TIME_MAX),
    note: widest(rows.map(noteOf), NOTE_MAX),
    title: Math.max(0, ...rows.map((job) => displayWidth(cleanText(job.title)))),
  }
}

/** Which columns one tier shows. */
interface Tier {
  tool: boolean
  note: boolean
  shortStatus: boolean
  title: boolean
  time: boolean
}

/** The tiers from the widest. A tier is chosen when its title still has room. */
const TIERS: readonly Tier[] = [
  { tool: true, note: true, shortStatus: false, title: true, time: true },
  { tool: true, note: false, shortStatus: false, title: true, time: true },
  { tool: false, note: false, shortStatus: false, title: true, time: true },
  { tool: false, note: false, shortStatus: true, title: true, time: true },
  { tool: false, note: false, shortStatus: true, title: false, time: true },
  { tool: false, note: false, shortStatus: true, title: false, time: false },
]

/** The cells that a tier shows besides the title: the id, the status, the rest. */
function fixedWidth(cols: Cols, tier: Tier): number {
  const status = tier.shortStatus ? cols.shortStatus : cols.status
  return (
    LEAD +
    cols.id +
    GAP +
    status +
    (tier.time ? GAP + cols.time : 0) +
    (tier.tool ? GAP + cols.tool : 0) +
    (tier.note && cols.note > 0 ? GAP + cols.note : 0)
  )
}

/** The tier to use and the width of the title column (0 when the tier has none). */
function chooseTier(cols: Cols, budget: number): { tier: Tier; title: number } {
  const last = TIERS[TIERS.length - 1] as Tier
  for (const tier of TIERS) {
    if (!tier.title) {
      if (fixedWidth(cols, tier) <= budget || !tier.time) return { tier, title: 0 }
      continue
    }
    const room = budget - fixedWidth(cols, tier) - GAP
    if (room >= Math.min(cols.title, MIN_TITLE)) return { tier, title: Math.min(cols.title, room) }
  }
  return { tier: last, title: 0 }
}

/** One row. `selected` paints the bar. */
function renderRow(
  job: JobRowView,
  cols: Cols,
  pick: { tier: Tier; title: number },
  selected: boolean,
  budget: number,
): string {
  const { tier, title } = pick
  const finished = !isJobActive(job.status)
  const body = (text: string): string =>
    selected ? c.boldBrightWhite(text) : finished ? c.dim(text) : text
  const status = tier.shortStatus ? shortStatusLabel(job.status) : statusLabel(job.status)
  const cells: string[] = [
    padEndDisplay(
      selected
        ? c.boldBrightWhite(cleanFit(job.id, cols.id))
        : c.dimViolet(cleanFit(job.id, cols.id)),
      cols.id,
    ),
  ]
  if (tier.tool) cells.push(padEndDisplay(body(cleanFit(job.tool, cols.tool)), cols.tool))
  if (tier.title) cells.push(padEndDisplay(body(cleanFit(job.title, title)), title))
  cells.push(
    padEndDisplay(
      statusStyle(job.status)(
        fitDisplayWidth(status, tier.shortStatus ? cols.shortStatus : cols.status),
      ),
      tier.shortStatus ? cols.shortStatus : cols.status,
    ),
  )
  if (tier.time) {
    cells.push(padStartDisplay(c.dim(fitDisplayWidth(timeOf(job), cols.time)), cols.time))
  }
  const note = tier.note && cols.note > 0 ? cleanFit(noteOf(job), cols.note) : ""
  if (note !== "") cells.push(c.dim(note))
  const marker = selected ? c.violet(SELECTED_MARKER) : " "
  const line = ` ${marker} ${cells.join(" ".repeat(GAP))}`
  const clipped = displayWidth(line) > budget ? truncateDisplayWidth(line, budget, "") : line
  if (!selected) return clipped
  const pad = " ".repeat(Math.max(0, budget - displayWidth(clipped)))
  return `${SEL_BG_OPEN}${clipped}${pad}${ANSI_CODES.BG_RESET}`
}

/** The rows `[start, end)` of a scroll window, and whether `more` lines frame it. */
interface Window {
  start: number
  end: number
  more: boolean
}

/**
 * A scroll window over `total` rows in `cap` lines. The selected row is
 * always inside it. With `cap` of 3 or more, a `↑ N more` line and a
 * `↓ N more` line frame the rows that do not fit. With less room the window
 * has only rows, so the selected row still shows.
 */
function windowOf(total: number, selected: number, cap: number): Window {
  if (total <= cap) return { start: 0, end: total, more: false }
  if (cap < 3) {
    const start = Math.max(0, Math.min(selected - Math.floor((cap - 1) / 2), total - cap))
    return { start, end: start + cap, more: false }
  }
  const win = cap - 2
  let start = Math.max(0, Math.min(selected - Math.floor(win / 2), total - win))
  let end = start + win
  // The line that a `more` row would take is free on a side that has no more.
  if (start === 0) end = Math.min(total, end + 1)
  else if (end === total) start = Math.max(0, start - 1)
  return { start, end, more: true }
}

/** A dim line under the marker column, cut to the budget. */
function noteLine(text: string, budget: number): string {
  return c.dim(fitDisplayWidth(`${" ".repeat(LEAD)}${text}`, budget))
}

/** The body: the rows of the window, with the `more` lines. */
function bodyRows(state: JobsOverlayState, cols: Cols, budget: number, cap: number): string[] {
  if (cap <= 0) return []
  if (state.rows.length === 0) return [noteLine("No background jobs.", budget)]
  const { start, end, more } = windowOf(state.rows.length, state.selected, cap)
  const pick = chooseTier(cols, budget)
  const out: string[] = []
  if (more && start > 0) out.push(noteLine(`↑ ${start} more`, budget))
  for (let i = start; i < end; i++) {
    const job = state.rows[i]
    if (job !== undefined) out.push(renderRow(job, cols, pick, i === state.selected, budget))
  }
  if (more && end < state.rows.length) {
    out.push(noteLine(`↓ ${state.rows.length - end} more`, budget))
  }
  return out
}

/**
 * The overlay lines, top to bottom. At most `input.rows` lines when a height
 * is given: the hint row goes first, then the body shrinks to the selected
 * row. An open prompt always stays on screen.
 */
export function renderJobsOverlay(
  state: JobsOverlayState,
  input: JobsOverlayRenderInput,
): string[] {
  const budget = rowBudget(input.columns)
  const limit =
    input.rows !== undefined && Number.isFinite(input.rows) && input.rows > 0
      ? Math.floor(input.rows)
      : Number.POSITIVE_INFINITY
  let chrome = chromeRows(state, budget)
  if (limit < chrome.length + 1 && chrome.length > 1) {
    // Too short for a body row. An open prompt stays (alone in one row),
    // else the hint row goes and the header stays.
    if (state.confirm !== null) {
      if (limit < 2) chrome = chrome.slice(1)
    } else {
      chrome = chrome.slice(0, 1)
    }
  }
  const cap = Math.max(0, limit - chrome.length)
  const lines = [...chrome, ...bodyRows(state, measure(state.rows), budget, cap)]
  return lines.slice(0, limit)
}
