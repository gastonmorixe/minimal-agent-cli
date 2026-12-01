/**
 * The live jobs UI with a fake core: the moved line on `tool_call_promoted`,
 * the result row on `job_settled`, the jobs footer from `jobs().list()`, and
 * nothing at all with no background provider.
 */

import { afterEach, describe, expect, it } from "bun:test"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { DEFAULT_PROMOTE_KEY } from "../config/terminal-config.ts"
import { InputCaptureStack } from "../input/input-capture-stack.ts"
import { ToolCallTracker } from "../ui/status/tool-calls.ts"
import { type FakeCoreOptions, fakeCore, fakeJob, settle } from "./live-jobs.fixtures.ts"
import { LiveJobsUi } from "./live-jobs-ui.ts"

let cleanup: Array<() => void> = []
afterEach(() => {
  for (const off of cleanup.splice(0)) off()
})

function harness(opts: FakeCoreOptions) {
  const fake = fakeCore(opts)
  const tracker = new ToolCallTracker()
  const stack = new InputCaptureStack()
  const lines: string[] = []
  const footer: string[][] = []
  const timers: Array<() => void> = []
  const cleared: unknown[] = []
  const ui = new LiveJobsUi({
    core: () => fake.core,
    tracker,
    captureStack: stack,
    promoteKey: DEFAULT_PROMOTE_KEY,
    subscribeEvents: fake.subscribeEvents,
    writeLines: (block) => lines.push(...block.map((line) => stripAnsi(line))),
    columns: () => 120,
    now: () => 14_000,
    setInterval: (cb) => {
      timers.push(cb)
      return timers.length
    },
    clearInterval: (handle) => cleared.push(handle),
  })
  ui.setFooterSink((next) => footer.push(next.map((line) => stripAnsi(line))))
  cleanup.push(() => ui.dispose())
  return { fake, tracker, stack, ui, lines, footer, timers, cleared }
}

describe("no background provider", () => {
  it("shows no footer, starts no timer and claims no key", async () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Bash", promotable: false }] })
    h.tracker.start("t1", "Bash", { command: "ls" })
    await settle()
    expect(h.footer).toEqual([])
    expect(h.timers).toEqual([])
    expect(h.stack.depth()).toBe(0)
    expect(h.tracker.snapshot().running[0]?.promotable === true).toBe(false)
  })
})

describe("transcript lines", () => {
  it("prints the call header and the moved line on tool_call_promoted", async () => {
    const h = harness({
      calls: [{ callId: "t1", tool: "Bash", promotable: true, startedAt: 0 }],
      jobs: [],
    })
    h.tracker.start("t1", "Bash", { command: "npm test" })
    expect(h.stack.dispatch("Ctrl+X")).toBe(true)
    await settle()
    h.fake.emit({
      type: "tool_call_promoted",
      id: "t1",
      tool: "Bash",
      jobId: "j8",
      trigger: "user",
    })
    expect(h.lines[0]).toContain("Bash  npm test")
    expect(h.lines[1]).toBe("  ↗ moved to background as j8 · 14s · /jobs to view · by you (ctrl+x)")
  })

  it("names the model and the policy triggers", () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Bash", promotable: true }] })
    h.tracker.start("t1", "Bash", {})
    h.fake.emit({
      type: "tool_call_promoted",
      id: "t1",
      tool: "Bash",
      jobId: "j1",
      trigger: "model",
    })
    h.fake.emit({
      type: "tool_call_promoted",
      id: "t1",
      tool: "Bash",
      jobId: "j2",
      trigger: "policy",
    })
    expect(h.lines.filter((line) => line.includes("asked by model"))).toHaveLength(1)
    expect(h.lines.filter((line) => line.includes("auto after"))).toHaveLength(1)
  })

  it("prints one neutral result row on job_settled (no delivery yet)", () => {
    const h = harness({})
    h.fake.emit({
      type: "job_settled",
      jobId: "j8",
      callId: "t1",
      tool: "Bash",
      title: "npm test",
      status: "failed",
      exitCode: 1,
      durationMs: 93_000,
    })
    expect(h.lines).toEqual(["◆ job j8 Bash npm test · failed (exit 1) · 1m33s"])
    expect(h.lines[0]).not.toContain("sent to the agent")
  })
})

describe("jobs footer", () => {
  it("shows the running jobs, refreshes on job events and on the timer", async () => {
    const h = harness({ jobs: [fakeJob("j8", "running", { summary: "npm test", startedAt: 0 })] })
    await settle()
    expect(h.footer.at(-1)?.[0]).toContain("jobs: j8 Bash npm test 14s")
    expect(h.timers).toHaveLength(1)
    h.fake.setJobs([fakeJob("j8", "done", { settledAt: 9000 })])
    h.timers[0]?.()
    await settle()
    expect(h.footer.at(-1)).toEqual([])
    h.fake.setJobs([fakeJob("j9", "running")])
    h.fake.emit({ type: "job_pending", jobIds: ["j9"] })
    await settle()
    expect(h.footer.at(-1)?.[0]).toContain("j9")
  })
})

describe("jobs footer timer", () => {
  it("runs only while a job is active, and stops when the last one ends", async () => {
    const h = harness({ jobs: [] })
    await settle()
    expect(h.timers).toHaveLength(0)
    h.fake.setJobs([fakeJob("j1", "running")])
    h.fake.emit({ type: "job_pending", jobIds: ["j1"] })
    await settle()
    expect(h.timers).toHaveLength(1)
    // More events while the job runs do not start a second timer.
    h.fake.emit({ type: "job_pending", jobIds: ["j1"] })
    await settle()
    expect(h.timers).toHaveLength(1)
    expect(h.cleared).toHaveLength(0)
    h.fake.setJobs([fakeJob("j1", "done", { settledAt: 5000 })])
    h.timers[0]?.()
    await settle()
    expect(h.cleared).toEqual([1])
    // The next job starts a new timer.
    h.fake.setJobs([fakeJob("j2", "running")])
    h.fake.emit({ type: "job_pending", jobIds: ["j2"] })
    await settle()
    expect(h.timers).toHaveLength(2)
  })

  it("does no work at all with no job: no timer, no footer write", async () => {
    const h = harness({ jobs: [] })
    await settle()
    expect(h.timers).toHaveLength(0)
    expect(h.footer).toEqual([])
  })

  it("does not call the sink again when the line did not change", async () => {
    const h = harness({ jobs: [fakeJob("j8", "running", { summary: "npm test", startedAt: 0 })] })
    await settle()
    expect(h.footer).toHaveLength(1)
    for (let tick = 0; tick < 3; tick++) {
      h.timers[0]?.()
      await settle()
    }
    expect(h.footer).toHaveLength(1)
    h.fake.setJobs([fakeJob("j8", "running", { summary: "npm test", startedAt: 4000 })])
    h.timers[0]?.()
    await settle()
    expect(h.footer).toHaveLength(2)
    expect(h.footer.at(-1)?.[0]).toContain("jobs: j8 Bash npm test 10s")
  })

  it("stops the timer on dispose", async () => {
    const h = harness({ jobs: [fakeJob("j1", "running")] })
    await settle()
    expect(h.timers).toHaveLength(1)
    h.ui.dispose()
    expect(h.cleared).toEqual([1])
  })
})

describe("memory of the call ids", () => {
  it("keeps state only for open calls: back to 0 after the calls end", async () => {
    const h = harness({
      calls: [
        { callId: "t1", tool: "Bash", promotable: true, startedAt: 100 },
        { callId: "t2", tool: "Write", promotable: false },
      ],
    })
    h.tracker.start("t1", "Bash", { command: "npm test" })
    h.tracker.start("t2", "Write", { file_path: "/tmp/a", content: "x".repeat(10_000) })
    expect(h.ui.trackedCallCount()).toBe(1)
    await h.ui.promote("t1", "/bg")
    expect(h.ui.trackedCallCount()).toBe(1)
    h.fake.calls.splice(0)
    h.tracker.end("t1")
    h.tracker.end("t2")
    expect(h.ui.trackedCallCount()).toBe(0)
  })

  it("keeps the label of a promote in flight, then drops it with the call", async () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Bash", promotable: true }] })
    h.tracker.start("t1", "Bash", { command: "sleep 9" })
    const pending = h.ui.promote("t1", "ctrl+x")
    // The call leaves the tracker before the outcome arrives: the label stays.
    h.tracker.end("t1")
    expect(h.ui.trackedCallCount()).toBe(1)
    await pending
    expect(h.ui.trackedCallCount()).toBe(0)
  })

  it("keeps no tool input: the moved header reads the open call, and a gone call has no target", () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Bash", promotable: true }] })
    h.tracker.start("t1", "Bash", { command: "npm test" })
    h.fake.emit({
      type: "tool_call_promoted",
      id: "t1",
      tool: "Bash",
      jobId: "j1",
      trigger: "user",
    })
    expect(h.lines[0]).toContain("Bash  npm test")
    h.tracker.end("t1")
    h.fake.emit({
      type: "tool_call_promoted",
      id: "t1",
      tool: "Bash",
      jobId: "j2",
      trigger: "user",
    })
    expect(h.lines[2]).toBe("» Bash")
  })

  it("a run of many calls leaves nothing behind", () => {
    const h = harness({ calls: [] })
    for (let i = 0; i < 200; i++) {
      const id = `t${i}`
      h.fake.calls.push({ callId: id, tool: "Write", promotable: i % 2 === 0, startedAt: i })
      h.tracker.start(id, "Write", { content: "y".repeat(1000) })
      h.fake.calls.splice(0)
      h.tracker.end(id)
    }
    expect(h.ui.trackedCallCount()).toBe(0)
  })
})
