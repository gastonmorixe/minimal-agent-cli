/**
 * The jobs footer widget and the hold line.
 *
 * While jobs run, the footer adds one line. Newest job first. When the line
 * is too long, the oldest jobs drop first and a `+N` counts them, and the
 * times stay:
 *
 * ```text
 * jobs: j8 Bash npm test 1m12s · j7 Grep TODO 41s
 * jobs: j8 Bash npm test 1m12s · +1
 * ```
 *
 * After Esc, the CLI holds the job results until the next user message. The
 * hold line says so, and how much the agent did since the last user input:
 *
 * ```text
 * 3 job results wait for your next message · 4 runs, 12k tokens since your last input
 * ```
 *
 * Both lines are dim. Pure: no clock, no I/O.
 *
 * @module ui/jobs/footer
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { formatTokenCount } from "../format/numbers.ts"
import { fitDisplayWidth } from "../format/text.ts"
import {
  cleanFit,
  cleanText,
  compareIdsNewestFirst,
  formatJobTime,
  isJobActive,
  rowBudget,
} from "./labels.ts"
import type { JobRowView } from "./types.ts"

/** The label at the start of the widget line. */
export const FOOTER_LABEL = "jobs:"

const SEP = " · "

/** The tool name keeps at most this many cells in a footer entry. */
const TOOL_MAX_CELLS = 12

/** What {@link renderJobsFooter} needs. */
export interface JobsFooterInput {
  /** Every job the CLI knows. Only a running or queued job shows. */
  jobs: readonly Pick<JobRowView, "id" | "tool" | "title" | "status" | "elapsedMs">[]
  /** Terminal width. The line is at most `columns - 1` cells wide. */
  columns: number
}

type FooterJob = JobsFooterInput["jobs"][number]

/** The time text of an entry: the run time, or `queued` for a job that waits. */
function entryTime(job: FooterJob): string {
  return job.status === "queued" ? "queued" : formatJobTime(job)
}

/** One entry: `j8 Bash npm test 1m12s`. The title may be cut to `titleRoom` cells. */
function entryText(job: FooterJob, titleRoom: number): string {
  const tool = cleanFit(job.tool, TOOL_MAX_CELLS)
  const title = titleRoom > 0 ? cleanFit(job.title, titleRoom) : ""
  const name = [tool, title].filter((part) => part !== "").join(" ")
  return [cleanText(job.id), name, entryTime(job)].filter((part) => part !== "").join(" ")
}

/** The widest full entry text of `job`. */
function fullEntry(job: FooterJob): string {
  return entryText(job, Number.MAX_SAFE_INTEGER)
}

/** The `+N` mark for `hidden` entries that do not show, with its separator. */
function hiddenMark(hidden: number): string {
  return hidden > 0 ? `${SEP}+${hidden}` : ""
}

/** The first entry, cut so that the whole line fits in `budget` cells. Keeps id and time. */
function squeezeFirst(job: FooterJob, hidden: number, budget: number): string {
  const lead = `${FOOTER_LABEL} `
  const mark = hiddenMark(hidden)
  const fixed = displayWidth(lead) + displayWidth(mark)
  const bare = entryText(job, 0)
  // Room for the title: the full entry minus the title is the fixed part.
  const room = budget - fixed - displayWidth(bare) - 1
  const tool = cleanFit(job.tool, TOOL_MAX_CELLS)
  if (room >= 2 && cleanText(job.title) !== "") {
    const title = cleanFit(job.title, room)
    return `${lead}${[cleanText(job.id), tool, title, entryTime(job)].filter((p) => p !== "").join(" ")}${mark}`
  }
  const withoutTool = [cleanText(job.id), entryTime(job)].join(" ")
  const noTool = `${lead}${withoutTool}${mark}`
  if (displayWidth(`${lead}${bare}${mark}`) <= budget) return `${lead}${bare}${mark}`
  if (displayWidth(noTool) <= budget) return noTool
  return fitDisplayWidth(`${lead}${withoutTool}${mark}`, budget)
}

/**
 * The jobs widget line, or `null` when no job runs or waits. Jobs go newest
 * first (highest id). When the full line is wider than the room, the oldest
 * jobs drop first and ` · +N` counts them. The first job keeps its id and its
 * time, and loses the title first, then the tool name.
 */
export function renderJobsFooter(input: JobsFooterInput): string | null {
  const active = input.jobs
    .filter((job) => isJobActive(job.status))
    .sort((a, b) => compareIdsNewestFirst(a.id, b.id))
  if (active.length === 0) return null
  const budget = rowBudget(input.columns)
  const lead = `${FOOTER_LABEL} `
  const entries = active.map(fullEntry)
  for (let shown = active.length; shown >= 2; shown--) {
    const text = `${lead}${entries.slice(0, shown).join(SEP)}${hiddenMark(active.length - shown)}`
    if (displayWidth(text) <= budget) return c.dim(text)
  }
  const first = active[0]
  if (first === undefined) return null
  return c.dim(squeezeFirst(first, active.length - 1, budget))
}

/** What {@link renderHoldLine} needs. */
export interface HoldLineInput {
  /** How many job results the CLI holds until the next user message. */
  held: number
  /** Agent runs since the last user input. Leave out to hide the counts. */
  runs?: number
  /** Tokens used since the last user input. Leave out to hide the counts. */
  tokens?: number
  /** Terminal width. The line is at most `columns - 1` cells wide. */
  columns: number
}

/** `1 run` or `4 runs`. */
function runsWord(runs: number): string {
  return runs === 1 ? "1 run" : `${runs} runs`
}

/** `1 token`, `12k tokens`. */
function tokensWord(tokens: number): string {
  const n = Math.max(0, tokens)
  return n === 1 ? "1 token" : `${formatTokenCount(n)} tokens`
}

/**
 * The hold line, or `null` when no result is held. The forms, from the
 * widest: the full line, the line without the counts, `3 job results held`,
 * `3 held`. The last form is cut with `…` when even it is too wide.
 */
export function renderHoldLine(input: HoldLineInput): string | null {
  const held = Math.floor(input.held)
  if (!Number.isFinite(held) || held <= 0) return null
  const budget = rowBudget(input.columns)
  const noun = held === 1 ? "job result waits" : "job results wait"
  const lead = `${held} ${noun} for your next message`
  const counts =
    input.runs !== undefined && input.tokens !== undefined
      ? `${runsWord(Math.max(0, Math.floor(input.runs)))}, ${tokensWord(input.tokens)} since your last input`
      : ""
  const forms = [
    counts ? `${lead}${SEP}${counts}` : lead,
    lead,
    `${held} job ${held === 1 ? "result" : "results"} held`,
    `${held} held`,
  ]
  const form = forms.find((text) => displayWidth(text) <= budget)
  return c.dim(form ?? fitDisplayWidth(forms[forms.length - 1] ?? "", budget))
}
