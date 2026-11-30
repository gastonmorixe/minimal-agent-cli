/**
 * State machine of the `/jobs` overlay. Pure: a key and a state give a new
 * state and, at most, one effect for the host to run. No clock, no I/O, no
 * core call. The host maps the effects to the job list of the agent core
 * (`stop(id)`, `stopAll()`) and closes the overlay on `close`.
 *
 * The overlay follows the queue-nav pattern of the live area (a key handler
 * that owns the keys while the overlay is open), so the keys are the same
 * strings: `ArrowUp`, `ArrowDown`, `Enter`, `Escape` and one printable
 * character.
 *
 * Keys:
 *
 * - `ArrowUp`, `ArrowDown`: move the selection. It stops at both ends.
 * - `s`: ask to stop the selected job. A job that is not active gives no
 *   prompt and no effect.
 * - `S`: ask to stop every active job. No active job: no prompt, no effect.
 * - `y` (while a prompt is open): run the stop. `n`, `N` and `Escape`: close
 *   the prompt only. Every other key is ignored while a prompt is open.
 * - `Escape` (no prompt): close the overlay.
 *
 * The rows come from {@link orderJobs}: running jobs first, then the jobs
 * that wait, then the finished jobs, each group with the highest id first.
 * Render with `renderJobsOverlay` (`overlay-render.ts`).
 *
 * @module ui/jobs/overlay
 */

import { compareIdsNewestFirst, isJobActive } from "./labels.ts"
import type { JobRowView } from "./types.ts"

/** A stop that waits for `y` or `n`. */
export type JobsOverlayConfirm =
  | {
      kind: "stop"
      /** The job to stop. */
      id: string
    }
  | { kind: "stopAll" }

/** What the host must do after a key. */
export type JobsOverlayEffect =
  | { kind: "stop"; id: string }
  | { kind: "stopAll" }
  | { kind: "close" }

/** The state of the overlay. Treat it as read-only: every step returns a new one. */
export interface JobsOverlayState {
  /** The jobs in display order (see {@link orderJobs}). */
  readonly rows: readonly JobRowView[]
  /** Index of the selected row. 0 when `rows` is empty. */
  readonly selected: number
  /** The open prompt, or `null`. */
  readonly confirm: JobsOverlayConfirm | null
}

/** The result of one key. */
export interface JobsOverlayStep {
  readonly state: JobsOverlayState
  /** Set when the host has work to do. The overlay is modal, so it consumes every key. */
  readonly effect?: JobsOverlayEffect
}

/** The group of a job for the order: running, then waiting, then finished. */
function rank(job: JobRowView): number {
  if (job.status === "running") return 0
  return job.status === "queued" ? 1 : 2
}

/**
 * The jobs in display order: running first, then queued, then finished
 * (the most recent first). In each group the highest numeric id goes first.
 * Returns a new array.
 */
export function orderJobs(jobs: readonly JobRowView[]): JobRowView[] {
  return jobs.slice().sort((a, b) => rank(a) - rank(b) || compareIdsNewestFirst(a.id, b.id))
}

/** The jobs that can still be stopped, in display order. */
export function activeJobs(state: Pick<JobsOverlayState, "rows">): JobRowView[] {
  return state.rows.filter((job) => isJobActive(job.status))
}

/** The selected job, or `undefined` for an empty list. */
export function selectedJob(state: JobsOverlayState): JobRowView | undefined {
  return state.rows[state.selected]
}

/** A new overlay state. The first row (the newest running job) is selected. */
export function createJobsOverlay(jobs: readonly JobRowView[]): JobsOverlayState {
  return { rows: orderJobs(jobs), selected: 0, confirm: null }
}

/** True while the prompt still has something to stop. */
function confirmStillValid(confirm: JobsOverlayConfirm, rows: readonly JobRowView[]): boolean {
  if (confirm.kind === "stopAll") return rows.some((job) => isJobActive(job.status))
  return rows.some((job) => job.id === confirm.id && isJobActive(job.status))
}

/**
 * Take a new job list into the state. The selection stays on the same job.
 * If that job is gone, the selection keeps its index, clamped. A prompt
 * closes when its job is no longer active, so `y` can never stop a job that
 * has already ended.
 */
export function refreshJobsOverlay(
  state: JobsOverlayState,
  jobs: readonly JobRowView[],
): JobsOverlayState {
  const rows = orderJobs(jobs)
  const keptId = state.rows[state.selected]?.id
  const at = keptId === undefined ? -1 : rows.findIndex((job) => job.id === keptId)
  const selected = at >= 0 ? at : Math.max(0, Math.min(rows.length - 1, state.selected))
  const confirm = state.confirm && confirmStillValid(state.confirm, rows) ? state.confirm : null
  return { rows, selected, confirm }
}

/** The step for a key that changes nothing. */
function same(state: JobsOverlayState): JobsOverlayStep {
  return { state }
}

/** Keys while a prompt is open: `y` runs it, `n` and `Escape` close it. */
function confirmKey(state: JobsOverlayState, key: string): JobsOverlayStep {
  const confirm = state.confirm
  if (confirm === null) return same(state)
  if (key === "y" || key === "Y") {
    const next = { ...state, confirm: null }
    if (!confirmStillValid(confirm, state.rows)) return { state: next }
    return {
      state: next,
      effect: confirm.kind === "stop" ? { kind: "stop", id: confirm.id } : { kind: "stopAll" },
    }
  }
  if (key === "n" || key === "N" || key === "Escape") return { state: { ...state, confirm: null } }
  return same(state)
}

/**
 * Apply one key. The overlay is modal: every key is consumed, and a key with
 * no meaning gives the same state object back.
 */
export function jobsOverlayKey(state: JobsOverlayState, key: string): JobsOverlayStep {
  if (state.confirm !== null) return confirmKey(state, key)
  const last = state.rows.length - 1
  switch (key) {
    case "ArrowUp":
      return state.selected <= 0
        ? same(state)
        : { state: { ...state, selected: state.selected - 1 } }
    case "ArrowDown":
      return state.selected >= last
        ? same(state)
        : { state: { ...state, selected: state.selected + 1 } }
    case "Escape":
      return { state, effect: { kind: "close" } }
    case "s": {
      const job = selectedJob(state)
      if (job === undefined || !isJobActive(job.status)) return same(state)
      return { state: { ...state, confirm: { kind: "stop", id: job.id } } }
    }
    case "S":
      if (activeJobs(state).length === 0) return same(state)
      return { state: { ...state, confirm: { kind: "stopAll" } } }
    default:
      return same(state)
  }
}
