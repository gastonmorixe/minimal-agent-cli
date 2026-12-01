/**
 * The one-line transcript row for a job result. It is dim, and it is not a
 * `❯` prompt echo:
 *
 * ```text
 * ◆ job j8 Bash npm test · failed (exit 1) · 1m33s · result sent to the agent
 * ```
 *
 * The line starts a run at idle, and the answer of that run follows it. Pure:
 * no clock, no I/O.
 *
 * @module ui/jobs/result-row
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { fitDisplayWidth } from "../format/text.ts"
import { formatDuration } from "../format/time.ts"
import { cleanFit, cleanText, rowBudget, statusLabel } from "./labels.ts"
import type { JobRowView } from "./types.ts"

/** The glyph at the start of the row. One cell. */
export const RESULT_GLYPH = "◆"

/** The tool name keeps at most this many cells. */
const TOOL_MAX_CELLS = 14

/** The title keeps at least this many cells before the row drops a trailing part. */
const MIN_TITLE_CELLS = 12

/** What {@link renderResultRow} needs. */
export interface ResultRowInput {
  /** A finished job. A job that still runs reads as `running`. */
  job: Pick<JobRowView, "id" | "tool" | "title" | "status" | "elapsedMs" | "delivered" | "detail">
  /** Terminal width. The row is at most `columns - 1` cells wide. */
  columns: number
  /**
   * Leave out the words about where the result went
   * (`result sent to the agent`). The live host sets it while core has no delivery report yet, so
   * the row only says that the job finished.
   */
  noDestination?: boolean
}

/**
 * The outcome words: `done`, `failed (exit 1)`, `timed out`, `stopped`,
 * `lost (harness stopped)`. The `detail` of the job goes in the parentheses.
 */
export function describeOutcome(job: Pick<JobRowView, "status" | "detail">): string {
  const detail = cleanText(job.detail ?? "") || (job.status === "lost" ? "harness stopped" : "")
  const word = statusLabel(job.status)
  return detail ? `${word} (${detail})` : word
}

/**
 * The part after the time: where the result went. The row prints when the
 * result reaches the agent, so only an explicit `delivered: false` (the
 * result is held for the next user message) reads as waiting.
 */
function destination(job: Pick<JobRowView, "delivered">): { full: string; short: string } {
  return job.delivered === false
    ? { full: "result waits for your next message", short: "result waits" }
    : { full: "result sent to the agent", short: "sent" }
}

/**
 * One dim row for the result of a job. The tail drops first: the words after
 * the time shrink to `sent`, then go, then the time goes. The title is cut
 * with an ellipsis down to a short stub before a tail part goes. A failed,
 * timed out or lost outcome is dim red.
 */
export function renderResultRow(input: ResultRowInput): string {
  const { job } = input
  const budget = rowBudget(input.columns)
  const id = cleanText(job.id)
  const tool = cleanFit(job.tool, TOOL_MAX_CELLS)
  const title = cleanText(job.title)
  const outcome = describeOutcome(job)
  const time = job.status === "lost" ? "" : formatDuration(job.elapsedMs)
  const where = input.noDestination ? { full: "", short: "" } : destination(job)
  const tails = [
    [outcome, time, where.full],
    [outcome, time, where.short],
    [outcome, time],
    [outcome],
  ].map((parts) => parts.filter((part) => part !== ""))
  const head = `${RESULT_GLYPH} job ${id}`
  const withTool = `${head} ${tool}`
  const titleW = displayWidth(title)
  for (const tail of tails) {
    const tailText = ` · ${tail.join(" · ")}`
    const used = displayWidth(withTool) + displayWidth(tailText)
    if (titleW === 0 && used <= budget) return paint(withTool, tailText, job)
    // One cell for the space before the title.
    const room = budget - used - 1
    if (titleW > 0 && room >= Math.min(titleW, MIN_TITLE_CELLS)) {
      return paint(`${withTool} ${fitDisplayWidth(title, room)}`, tailText, job)
    }
  }
  // No tail fits next to a readable title: lead with the id and the outcome.
  const bare = ` · ${outcome}`
  const plain = `${head}${bare}`
  if (displayWidth(plain) <= budget) return paint(head, bare, job)
  return c.dim(fitDisplayWidth(plain, budget))
}

/** Dim row, with the outcome in dim red when the job did not end well. */
function paint(lead: string, tail: string, job: Pick<JobRowView, "status">): string {
  const bad = job.status === "failed" || job.status === "timedout" || job.status === "lost"
  if (!bad) return c.dim(`${lead}${tail}`)
  const sep = " · "
  const rest = tail.slice(sep.length)
  const cut = rest.indexOf(sep)
  const outcome = cut < 0 ? rest : rest.slice(0, cut)
  const after = cut < 0 ? "" : rest.slice(cut)
  return `${c.dim(`${lead}${sep}`)}${c.dimRed(outcome)}${c.dim(after)}`
}
