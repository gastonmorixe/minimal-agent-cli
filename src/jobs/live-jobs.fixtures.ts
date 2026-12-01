/**
 * Test fakes of the live jobs UI: a fake core with running calls, promote
 * requests and a fake jobs client.
 *
 * @module jobs/live-jobs.fixtures
 */

import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import type { JobStatusView, JobsCore } from "./live-jobs-ui.ts"

/** One fake running call. */
export interface FakeCall {
  callId: string
  tool: string
  promotable: boolean
  phase?: "waiting" | "running" | "settled"
  startedAt?: number
}

/** Options of {@link fakeCore}. */
export interface FakeCoreOptions {
  calls?: FakeCall[]
  /** The jobs of the fake client. `null` or unset: no background provider. */
  jobs?: JobStatusView[] | null
}

/** A fake core: running calls, recorded promotes, an optional jobs client. */
export function fakeCore(opts: FakeCoreOptions = {}) {
  const calls: FakeCall[] = [...(opts.calls ?? [])]
  const promotes: string[] = []
  const stops: string[] = []
  let jobs: JobStatusView[] | null = opts.jobs === undefined ? null : opts.jobs
  const listeners = new Set<(event: AgentEvent) => void>()
  let nextJob = 1
  const client = {
    start: async () => ({ jobId: "jx" }),
    status: async (id: string) => jobs?.find((job) => job.jobId === id),
    stop: async (id: string) => {
      stops.push(id)
      return true
    },
    list: async () => jobs ?? [],
  }
  const core: JobsCore = {
    runningCalls: () =>
      calls.map((call) => ({
        callId: call.callId,
        tool: call.tool,
        phase: call.phase ?? "running",
        promotable: call.promotable,
        startedAt: call.startedAt ?? 0,
      })),
    promoteToolCall: async (callId) => {
      promotes.push(callId)
      const at = calls.findIndex((call) => call.callId === callId)
      if (at < 0) return { ok: false, why: "unknown-call" }
      return { ok: true, jobId: `j${nextJob++}` }
    },
    jobs: () => (jobs === null ? undefined : client),
  }
  return {
    core,
    calls,
    promotes,
    stops,
    setJobs: (next: JobStatusView[] | null) => {
      jobs = next
    },
    subscribeEvents: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit: (event: AgentEvent) => {
      for (const listener of [...listeners]) listener(event)
    },
    /** The count of live event listeners. */
    listenerCount: () => listeners.size,
  }
}

/** A job status for the fake jobs client. */
export function fakeJob(
  jobId: string,
  status: JobStatusView["status"],
  extra: Partial<JobStatusView> = {},
): JobStatusView {
  return { jobId, tool: "Bash", status, startedAt: 0, summary: `run ${jobId}`, ...extra }
}

/** Let the queued promise callbacks run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}
