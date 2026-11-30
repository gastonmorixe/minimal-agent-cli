/**
 * View model of the background jobs UI.
 *
 * The CLI owns this shape. The renderers in this folder read it and nothing
 * else: no core type, no clock, no I/O. The live wiring maps the job list of
 * the agent core to {@link JobRowView} rows and passes the current elapsed
 * time of each running job on every render.
 *
 * @module ui/jobs/types
 */

/**
 * Where a job is in its life.
 *
 * - `running`: the work runs now.
 * - `queued`: the job waits for a free slot.
 * - `done`: the work ended without an error.
 * - `failed`: the work ended with an error.
 * - `timedout`: the deadline ended the work.
 * - `stopped`: the user or the model stopped the work.
 * - `lost`: the harness stopped, so the end of the work is not known.
 */
export type JobStatus = "running" | "queued" | "done" | "failed" | "timedout" | "stopped" | "lost"

/** Who moved a call to the background, and how. */
export type JobTrigger =
  | {
      kind: "user"
      /** The key or command the user used, for example `ctrl+x` or `/bg`. */
      keyLabel?: string
    }
  | {
      kind: "policy"
      /** The run time after which the policy moved the call, in ms. */
      afterMs: number
    }
  | { kind: "model" }

/** One job, as the jobs UI shows it. */
export interface JobRowView {
  /** The job id, for example `j8`. The digits give the order. */
  id: string
  /** The tool name, for example `Bash`. */
  tool: string
  /** One line that tells the job apart, for example the command. */
  title: string
  status: JobStatus
  /** Run time so far for an active job, or the total run time for a finished one. */
  elapsedMs: number
  /**
   * The total run time that the harness allows, counted from the same start
   * as `elapsedMs`. The overlay shows the time that is left. It is only for
   * a running job.
   */
  deadlineMs?: number
  /** True when the agent has the result of the job. */
  delivered?: boolean
  trigger?: JobTrigger
  /** A short fact about the end, for example `exit 1`. */
  detail?: string
}
