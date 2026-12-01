/**
 * The live background jobs UI of the interactive REPL (PROPOSAL 10.1 to 10.3):
 *
 * - the promotable flag of each running row of the tool tree, from
 *   `AgentCore.runningCalls()`, refreshed on every tool call change;
 * - the promote key (`keys.promote`, default Ctrl+X) as a capture on the
 *   input capture stack, live only while a promotable call runs (or focus
 *   mode is open). One promotable call: promote it. Two or more: open focus
 *   mode (Up and Down move, the key promotes the focused call, Esc closes);
 * - the transcript lines: the moved line on `tool_call_promoted`, and the
 *   result row on `job_settled`;
 * - the jobs footer line from `AgentCore.jobs()?.list()`, refreshed on job
 *   events and, while a job is active, on a slow timer.
 *
 * With no background provider (no promotable call, `jobs()` undefined) it
 * shows nothing and claims no key, so the REPL looks and acts as before.
 *
 * @module jobs/live-jobs-ui
 */

import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import type { PromoteKey } from "../config/terminal-config.ts"
import type { CaptureDisposer, InputCaptureStack } from "../input/input-capture-stack.ts"
import { TOOL_PRESENTATION } from "../plugins-ui/tool-presentation.ts"
import { ansiStyle as c } from "../terminal-kit/ansi.ts"
import { renderJobsFooter } from "../ui/jobs/footer.ts"
import { isJobActive } from "../ui/jobs/labels.ts"
import { renderMovedLine } from "../ui/jobs/moved-line.ts"
import { renderResultRow } from "../ui/jobs/result-row.ts"
import type { JobRowView, JobTrigger } from "../ui/jobs/types.ts"
import type { ToolCallTracker } from "../ui/status/tool-calls.ts"
import { shortTarget } from "../ui/status/tool-tree.ts"

/** The public core API the jobs UI reads. Every member is optional for fakes. */
export type JobsCore = Partial<Pick<AgentCore, "runningCalls" | "promoteToolCall" | "jobs">>

/** One background job status, as `JobsClient.list()` gives it. */
export type JobStatusView = Awaited<
  ReturnType<NonNullable<ReturnType<AgentCore["jobs"]>>["list"]>
>[number]

/** The capture id of the promote key on the input capture stack. */
export const PROMOTE_CAPTURE_ID = "host:promote"

/** The slow refresh period of the jobs footer while jobs run, in ms. */
export const JOBS_FOOTER_REFRESH_MS = 1000

/** What {@link LiveJobsUi} needs. */
export interface LiveJobsUiDeps {
  /** The core, or `null` (no core: the UI stays off). */
  core: () => JobsCore | null
  /** The tool call tracker of the live tree, or `null`. */
  tracker: ToolCallTracker | null
  /** The input capture stack of the editor, or `null`. */
  captureStack: InputCaptureStack | null
  /** The promote key, or `null` when `keys.promote` is off. */
  promoteKey: PromoteKey | null
  /** Listen to every core event, also between runs. Absent: no event lines. */
  subscribeEvents?: (listener: (event: AgentEvent) => void) => () => void
  /** Write a block of transcript lines in turn order. */
  writeLines: (lines: readonly string[]) => void
  /** Terminal width. */
  columns: () => number
  /** Wall clock. Default `Date.now`. */
  now?: () => number
  /** Timer injection for tests. Default: the real ones. */
  setInterval?: (cb: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
}

/** The result of a promote request from the UI. */
export type PromoteRequestResult = "promoted" | "refused" | "none"

/** The live jobs UI of one REPL. Call {@link dispose} when the REPL ends. */
export class LiveJobsUi {
  private readonly deps: LiveJobsUiDeps
  private readonly now: () => number
  private releaseCapture: CaptureDisposer | null = null
  private readonly unsubscribers: Array<() => void> = []
  /**
   * The key label of each user promote in flight, by call id (`ctrl+x`,
   * `/bg`). Pruned on every tracker change and on every promote outcome, so
   * it never holds the id of a call that is gone.
   */
  private readonly userLabels = new Map<string, string>()
  /**
   * The start time of each promotable call seen, by call id (epoch ms). Ids
   * only: the tool input stays in the tracker. Pruned like `userLabels`.
   */
  private readonly startedAt = new Map<string, number>()
  /** The ids of the user promotes that wait for the outcome of core. */
  private readonly promoting = new Set<string>()
  private footerSink: (lines: string[]) => void = () => {}
  /** The last footer line given to the sink. `null`: no line. */
  private footerLine: string | null = null
  private footerTimer: unknown = null
  private footerBusy = false
  private disposed = false
  private refreshing = false
  /** Listeners of a job list change (the `/jobs` overlay). */
  private readonly listListeners = new Set<(jobs: readonly JobStatusView[]) => void>()

  constructor(deps: LiveJobsUiDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    const tracker = deps.tracker
    if (tracker) {
      tracker.promoteLabel = deps.promoteKey?.label ?? null
      this.unsubscribers.push(tracker.subscribe(() => this.refreshPromotable()))
    }
    if (deps.subscribeEvents) {
      this.unsubscribers.push(deps.subscribeEvents((event) => this.onEvent(event)))
    }
  }

  /**
   * The count of call ids that the UI keeps state for (start times and user
   * labels). It is bounded by the open calls of the run and goes back to 0
   * when the calls end.
   */
  trackedCallCount(): number {
    return new Set([...this.startedAt.keys(), ...this.userLabels.keys()]).size
  }

  /** The jobs client of the core, or `undefined` with no background provider. */
  jobs(): ReturnType<AgentCore["jobs"]> {
    const core = this.deps.core()
    return typeof core?.jobs === "function" ? core.jobs() : undefined
  }

  /**
   * Set the footer sink and read the job list once. With no jobs client the
   * footer stays empty and no timer runs. The slow timer runs only while a
   * job is active (see {@link refreshJobs}).
   */
  setFooterSink(sink: (lines: string[]) => void): void {
    this.footerSink = sink
    this.footerLine = null
    void this.refreshJobs()
  }

  /** Call `listener` with each new job list. Returns the function that stops it. */
  onJobList(listener: (jobs: readonly JobStatusView[]) => void): () => void {
    this.listListeners.add(listener)
    return () => {
      this.listListeners.delete(listener)
    }
  }

  /** The promotable running calls, oldest first (core order, then start time). */
  promotableCalls(): { callId: string; tool: string; startedAt: number }[] {
    const core = this.deps.core()
    if (typeof core?.runningCalls !== "function") return []
    return core
      .runningCalls()
      .filter((info) => info.promotable && info.phase === "running")
      .map((info) => ({ callId: info.callId, tool: info.tool, startedAt: info.startedAt }))
  }

  /**
   * Ask core to promote `callId`. `label` is the key or command the user used
   * (`ctrl+x`, `/bg`). Returns the refusal reason, or `null` when it moved.
   */
  async promote(callId: string, label: string): Promise<string | null> {
    const core = this.deps.core()
    if (typeof core?.promoteToolCall !== "function") return "no-background-port"
    this.userLabels.set(callId, label)
    this.promoting.add(callId)
    try {
      const outcome = await core.promoteToolCall(callId, { trigger: "user", reason: label })
      if (outcome.ok) return null
      this.userLabels.delete(callId)
      return outcome.why
    } finally {
      this.promoting.delete(callId)
      this.pruneSeen()
    }
  }

  /**
   * The promote key was pressed (PROPOSAL 10.1, 10.2). True when the key did
   * something: it promoted a call or opened focus mode.
   */
  pressPromote(): boolean {
    const tracker = this.deps.tracker
    const calls = this.promotableCalls()
    const focus = tracker?.focusId() ?? null
    if (focus !== null) {
      tracker?.setFocus(null)
      if (calls.some((call) => call.callId === focus)) this.promoteFromKey(focus)
      return true
    }
    const first = calls[0]
    if (first === undefined) return false
    if (calls.length === 1 || !tracker) {
      this.promoteFromKey(first.callId)
      return true
    }
    tracker.setFocus(first.callId)
    return true
  }

  /** Stop the timers, the subscriptions and the capture. */
  dispose(): void {
    this.disposed = true
    for (const off of this.unsubscribers.splice(0)) off()
    this.releasePromoteCapture()
    this.syncFooterTimer(false)
    this.listListeners.clear()
    this.userLabels.clear()
    this.startedAt.clear()
    this.promoting.clear()
  }

  /** Promote from the key. A refusal prints one dim line. */
  private promoteFromKey(callId: string): void {
    const label = this.deps.promoteKey?.label ?? "key"
    void this.promote(callId, label).then((why) => {
      if (why !== null && why !== "already-settled" && !this.disposed) {
        this.deps.writeLines([c.dim(`  not moved to background (${why})`)])
      }
    })
  }

  /**
   * Feed the `promotable` flag of each row from core, keep focus mode on a
   * promotable call, and keep the promote capture live only while it is
   * needed.
   */
  private refreshPromotable(): void {
    const tracker = this.deps.tracker
    if (!tracker || this.refreshing || this.disposed) return
    this.refreshing = true
    try {
      const calls = this.promotableCalls()
      for (const call of calls) this.startedAt.set(call.callId, call.startedAt)
      this.pruneSeen()
      tracker.setPromotable(new Set(calls.map((call) => call.callId)))
      const focus = tracker.focusId()
      if (focus !== null && !calls.some((call) => call.callId === focus)) {
        tracker.setFocus(calls.length >= 2 ? (calls[0]?.callId ?? null) : null)
      }
      const live = calls.length > 0 || tracker.focusId() !== null
      if (live) this.holdPromoteCapture()
      else this.releasePromoteCapture()
    } finally {
      this.refreshing = false
    }
  }

  /**
   * Drop the ids that no open call of the tracker owns and that wait for no
   * promote outcome. This bounds `startedAt` and `userLabels` by the open
   * calls of the run.
   */
  private pruneSeen(): void {
    const open = new Set((this.deps.tracker?.openCalls() ?? []).map((call) => call.id))
    for (const map of [this.startedAt, this.userLabels]) {
      for (const id of [...map.keys()]) {
        if (!open.has(id) && !this.promoting.has(id)) map.delete(id)
      }
    }
  }

  private holdPromoteCapture(): void {
    const stack = this.deps.captureStack
    if (!stack || this.releaseCapture !== null) return
    this.releaseCapture = stack.push(PROMOTE_CAPTURE_ID, (key) => this.onCaptureKey(key))
  }

  private releasePromoteCapture(): void {
    this.releaseCapture?.()
    this.releaseCapture = null
  }

  /** The capture handler: the promote key, and Up, Down and Esc in focus mode. */
  private onCaptureKey(key: string): boolean {
    const promoteName = this.deps.promoteKey?.name
    if (promoteName !== undefined && key === promoteName) return this.pressPromote()
    const tracker = this.deps.tracker
    const focus = tracker?.focusId() ?? null
    if (!tracker || focus === null) return false
    if (key === "Escape" || key === "EscapeEscape") {
      tracker.setFocus(null)
      return true
    }
    if (key !== "ArrowUp" && key !== "ArrowDown") return false
    const ids = this.promotableCalls().map((call) => call.callId)
    const at = ids.indexOf(focus)
    const next = key === "ArrowUp" ? Math.max(0, at - 1) : Math.min(ids.length - 1, at + 1)
    tracker.setFocus(ids[next] ?? focus)
    return true
  }

  private onEvent(event: AgentEvent): void {
    if (this.disposed) return
    switch (event.type) {
      case "tool_call_promoted":
        this.writeMoved(event)
        void this.refreshJobs()
        return
      case "job_settled":
        this.writeSettled(event)
        void this.refreshJobs()
        return
      case "job_pending":
      case "job_delivered":
        void this.refreshJobs()
        return
      default:
        return
    }
  }

  /** The moved line under a header of the call (PROPOSAL 10.3). */
  private writeMoved(event: Extract<AgentEvent, { type: "tool_call_promoted" }>): void {
    const started = this.startedAt.get(event.id)
    const elapsedMs = started === undefined ? 0 : Math.max(0, this.now() - started)
    const trigger = this.triggerOf(event.trigger, event.id, elapsedMs)
    const call = this.deps.tracker?.openCalls().find((open) => open.id === event.id)
    const columns = this.deps.columns()
    const icon = TOOL_PRESENTATION.get(event.tool)?.icon ?? "»"
    const target = call ? shortTarget(event.tool, call.input, process.cwd(), process.env.HOME) : ""
    const header = c.dim(`${icon} ${event.tool}${target ? `  ${target}` : ""}`)
    const moved = renderMovedLine({ id: event.jobId, elapsedMs, trigger, columns })
    this.userLabels.delete(event.id)
    this.startedAt.delete(event.id)
    this.deps.writeLines([header, moved])
  }

  private triggerOf(kind: string, callId: string, elapsedMs: number): JobTrigger {
    if (kind === "policy") return { kind: "policy", afterMs: elapsedMs }
    if (kind === "model") return { kind: "model" }
    const keyLabel = this.userLabels.get(callId)
    return keyLabel ? { kind: "user", keyLabel } : { kind: "user" }
  }

  /**
   * The one-line result row of a settled job. Core part 1 has no delivery
   * report yet, so the row says only that the job finished.
   * TODO(bg-promote part 2): pass `delivered` from `job_delivered` and the
   * hold state (`job_hold`), and drop `noDestination`, so the row says
   * `result sent to the agent` or `result waits for your next message`.
   */
  private writeSettled(event: Extract<AgentEvent, { type: "job_settled" }>): void {
    const job: JobRowView = {
      id: event.jobId,
      tool: event.tool,
      title: event.title,
      status: event.status,
      elapsedMs: event.durationMs,
      ...(event.exitCode !== undefined && event.status === "failed"
        ? { detail: `exit ${event.exitCode}` }
        : {}),
    }
    this.deps.writeLines([
      renderResultRow({ job, columns: this.deps.columns(), noDestination: true }),
    ])
  }

  /**
   * Read the job list, then paint the footer and tell the overlay. The sink
   * gets a line only when it changed. The slow timer runs only while the list
   * has an active job, so an idle session does no work.
   */
  private async refreshJobs(): Promise<void> {
    const client = this.jobs()
    if (client === undefined || this.footerBusy || this.disposed) return
    this.footerBusy = true
    try {
      const list = await client.list()
      if (this.disposed) return
      const line = renderJobsFooter({
        jobs: list.map((job) => jobRowOf(job, this.now())),
        columns: this.deps.columns(),
      })
      if (line !== this.footerLine) {
        this.footerLine = line
        this.footerSink(line === null ? [] : [line])
      }
      this.syncFooterTimer(list.some((job) => isJobActive(job.status)))
      for (const listener of [...this.listListeners]) listener(list)
    } catch {
      // A failed list keeps the last footer. The next tick tries again.
    } finally {
      this.footerBusy = false
    }
  }

  /** Start the slow footer timer while a job is active, stop it when none is. */
  private syncFooterTimer(active: boolean): void {
    if (active && this.footerTimer === null && !this.disposed) {
      const setI = this.deps.setInterval ?? ((cb, ms) => setInterval(cb, ms))
      this.footerTimer = setI(() => void this.refreshJobs(), JOBS_FOOTER_REFRESH_MS)
      ;(this.footerTimer as { unref?: () => void }).unref?.()
    } else if (!active && this.footerTimer !== null) {
      const clearI = this.deps.clearInterval ?? ((h) => clearInterval(h as never))
      clearI(this.footerTimer)
      this.footerTimer = null
    }
  }
}

/** Map one core job status to the view row of the jobs UI. */
export function jobRowOf(job: JobStatusView, now: number): JobRowView {
  const end = job.settledAt ?? now
  return {
    id: job.jobId,
    tool: job.tool,
    title: job.summary,
    status: job.status,
    elapsedMs: Math.max(0, end - job.startedAt),
  }
}
