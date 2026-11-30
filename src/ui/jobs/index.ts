/**
 * Pure render and state of the background jobs UI: the moved-to-background
 * line, the footer widget, the hold line, the result row and the `/jobs`
 * overlay. No live wiring lives here.
 *
 * @module ui/jobs
 */

export {
  type HoldLineInput,
  type JobsFooterInput,
  renderHoldLine,
  renderJobsFooter,
} from "./footer.ts"
export { describeTrigger, type MovedLineInput, renderMovedLine } from "./moved-line.ts"
export {
  activeJobs,
  createJobsOverlay,
  type JobsOverlayConfirm,
  type JobsOverlayEffect,
  type JobsOverlayState,
  type JobsOverlayStep,
  jobsOverlayKey,
  orderJobs,
  refreshJobsOverlay,
  selectedJob,
} from "./overlay.ts"
export { type JobsOverlayRenderInput, noteOf, renderJobsOverlay } from "./overlay-render.ts"
export { describeOutcome, type ResultRowInput, renderResultRow } from "./result-row.ts"
export type { JobRowView, JobStatus, JobTrigger } from "./types.ts"
