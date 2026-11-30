/**
 * The transcript line that tells the user a tool call moved to the
 * background. The call row leaves the live tool tree, and this line stays in
 * the scrollback under the call header:
 *
 * ```text
 * » Bash  npm test
 *   ↗ moved to background as j8 · 14s · /jobs to view · by you (ctrl+x)
 * ```
 *
 * A trigger other than the user reads `auto after 60s` or `asked by model`.
 * The line is dim. Pure: no clock, no I/O.
 *
 * @module ui/jobs/moved-line
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { ansiStyle as c } from "../../terminal-kit/ansi.ts"
import { fitDisplayWidth } from "../format/text.ts"
import { formatDuration } from "../format/time.ts"
import { cleanText, rowBudget } from "./labels.ts"
import type { JobTrigger } from "./types.ts"

/** The glyph at the start of the line. One cell. */
export const MOVED_GLYPH = "↗"

/** The indent under the call header, so the line reads as its child. */
const INDENT = "  "

/** What {@link renderMovedLine} needs. */
export interface MovedLineInput {
  /** The job id, for example `j8`. */
  id: string
  /** How long the call ran before it moved, in ms. */
  elapsedMs: number
  trigger: JobTrigger
  /** Terminal width. The line is at most `columns - 1` cells wide. */
  columns: number
}

/** A delay as the user reads it: `60s` up to two minutes, then `3m`, `1h05m`. */
function formatAfter(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "a set time"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 120_000) return `${Math.round(ms / 1000)}s`
  return formatDuration(ms)
}

/**
 * The trigger as a phrase: `by you (ctrl+x)`, `auto after 60s` or
 * `asked by model`. A user trigger with no key label reads `by you`.
 */
export function describeTrigger(trigger: JobTrigger): string {
  if (trigger.kind === "user") {
    const key = cleanText(trigger.keyLabel ?? "")
    return key ? `by you (${key})` : "by you"
  }
  if (trigger.kind === "policy") return `auto after ${formatAfter(trigger.afterMs)}`
  return "asked by model"
}

/**
 * One dim line for a call that moved to the background. Parts drop in this
 * order when the room is short: `/jobs to view`, the long words of the
 * lead, the trigger, the time. The last form is cut with `…`.
 */
export function renderMovedLine(input: MovedLineInput): string {
  const id = cleanText(input.id)
  const time = formatDuration(input.elapsedMs)
  const trigger = describeTrigger(input.trigger)
  const lead = `${MOVED_GLYPH} moved to background as ${id}`
  const short = `${MOVED_GLYPH} to bg as ${id}`
  const forms = [
    `${lead} · ${time} · /jobs to view · ${trigger}`,
    `${lead} · ${time} · ${trigger}`,
    `${lead} · ${time}`,
    `${short} · ${time}`,
    short,
    `${MOVED_GLYPH} ${id}`,
  ]
  const budget = rowBudget(input.columns) - INDENT.length
  const form = forms.find((text) => displayWidth(text) <= budget)
  return c.dim(`${INDENT}${form ?? fitDisplayWidth(forms[forms.length - 1] ?? "", budget)}`)
}
