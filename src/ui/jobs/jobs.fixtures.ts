/**
 * Shared fixtures for the jobs UI tests: job rows, an ANSI stripper and the
 * width check that every renderer must keep.
 */

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import type { JobRowView } from "./types.ts"

/** Remove SGR escapes, so a test reads the plain text. */
export const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/gu, "")

/** The widths every renderer test runs at: wide, a common size, narrow, very narrow. */
export const WIDTHS = [160, 120, 80, 60, 40, 30, 20, 12] as const

/** True when a line fits a terminal of `columns` columns without a wrap. */
export const fits = (line: string, columns: number): boolean =>
  displayWidth(line) <= Math.max(1, columns - 1)

/** A job row with defaults for the fields that a test does not care about. */
export function job(over: Partial<JobRowView> & Pick<JobRowView, "id">): JobRowView {
  return { tool: "Bash", title: "npm test", status: "running", elapsedMs: 72_000, ...over }
}

/** The five rows of the design sketch: two running, three finished. */
export function sketchJobs(): JobRowView[] {
  return [
    job({ id: "j8", tool: "Bash", title: "npm test", elapsedMs: 72_000, deadlineMs: 600_000 }),
    job({ id: "j7", tool: "Grep", title: "TODO in .", elapsedMs: 41_000 }),
    job({
      id: "j6",
      tool: "Bash",
      title: "bun run build",
      status: "done",
      elapsedMs: 182_000,
      delivered: true,
    }),
    job({
      id: "j5",
      tool: "Fetch",
      title: "https://example.com",
      status: "failed",
      elapsedMs: 4000,
      delivered: true,
    }),
    job({
      id: "j4",
      tool: "Bash",
      title: "sleep 999",
      status: "lost",
      elapsedMs: 0,
      delivered: true,
    }),
  ]
}

/** A copy of `jobs` where the job `id` has the fields of `over`. */
export function patchJob(
  jobs: readonly JobRowView[],
  id: string,
  over: Partial<JobRowView>,
): JobRowView[] {
  return jobs.map((row) => (row.id === id ? Object.assign({}, row, over) : row))
}
