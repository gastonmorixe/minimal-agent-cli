/**
 * Small pure helpers that the jobs renderers share: text clean-up, status
 * words and colors, time and id order.
 *
 * @module ui/jobs/labels
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { type AnsiWrapper, ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { fitDisplayWidth, toCellText } from "../format/text.ts"
import { formatDuration } from "../format/time.ts"
import type { JobRowView, JobStatus } from "./types.ts"

/** The time text of a job whose run time is not known (`lost`). */
export const UNKNOWN_TIME = "..."

/** The terminal width that a renderer assumes when the caller gives none. */
export const DEFAULT_COLUMNS = 80

/**
 * The cell budget of a row in a terminal of `columns` columns. A row is at
 * most `columns - 1` cells wide, so the terminal never wraps it (the same
 * rule as the tool tree). A width that is not a positive number gives the
 * default terminal width.
 */
export function rowBudget(columns: number): number {
  const safe = Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : DEFAULT_COLUMNS
  return Math.max(1, safe - 1)
}

/** One line of plain text: no control characters, no ANSI, one space between words. */
export function cleanText(text: string): string {
  return toCellText(text).replace(/\s+/gu, " ").trim()
}

/** `cleanText`, cut to `width` cells with a `…` when it is longer. */
export function cleanFit(text: string, width: number): string {
  return fitDisplayWidth(cleanText(text), width)
}

/** True while the job can still be stopped: it runs or it waits. */
export function isJobActive(status: JobStatus): boolean {
  return status === "running" || status === "queued"
}

/** The status word of a job, for a row. */
export function statusLabel(status: JobStatus): string {
  return status === "timedout" ? "timed out" : status
}

/** The status word in at most four cells, for a narrow row. */
export function shortStatusLabel(status: JobStatus): string {
  switch (status) {
    case "running":
      return "run"
    case "queued":
      return "wait"
    case "failed":
      return "fail"
    case "timedout":
      return "tout"
    case "stopped":
      return "stop"
    default:
      return status
  }
}

/** The color of a status word. */
export function statusStyle(status: JobStatus): AnsiWrapper {
  switch (status) {
    case "running":
      return c.cyan
    case "done":
      return c.green
    case "failed":
      return c.red
    case "timedout":
    case "lost":
      return c.gold
    default:
      return c.dim
  }
}

/** `1m12s`, `41s`, `3m02s`. `...` for a lost job, because its run time is not known. */
export function formatJobTime(job: Pick<JobRowView, "status" | "elapsedMs">): string {
  return job.status === "lost" ? UNKNOWN_TIME : formatDuration(job.elapsedMs)
}

/** The digits at the end of a job id, or `NaN` when it has none. */
function idNumber(id: string): number {
  const match = /(\d+)\s*$/u.exec(id)
  return match?.[1] === undefined ? Number.NaN : Number(match[1])
}

/**
 * Compare two job ids, the highest number first. An id with no digits goes
 * after the ids with digits, and those sort by text.
 */
export function compareIdsNewestFirst(a: string, b: string): number {
  const na = idNumber(a)
  const nb = idNumber(b)
  const aNum = !Number.isNaN(na)
  const bNum = !Number.isNaN(nb)
  if (aNum && bNum && na !== nb) return nb - na
  if (aNum !== bNum) return aNum ? -1 : 1
  return a < b ? 1 : a > b ? -1 : 0
}

/** The longest cell width in `texts`, 0 for none. */
export function maxWidth(texts: readonly string[]): number {
  let max = 0
  for (const text of texts) max = Math.max(max, displayWidth(text))
  return max
}
