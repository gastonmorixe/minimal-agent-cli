/**
 * `wireLiveJobs` end to end with a fake core: the teardown leaves nothing
 * behind, and the host commands say there is nothing once the REPL ended.
 */

import { afterEach, describe, expect, it } from "bun:test"
import type { CommandResult, ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { InputCaptureStack } from "../input/input-capture-stack.ts"
import { ToolCallTracker } from "../ui/status/tool-calls.ts"
import { NO_JOBS_TEXT, NOTHING_TO_PROMOTE_TEXT } from "./jobs-commands.ts"
import { fakeCore, fakeJob, settle } from "./live-jobs.fixtures.ts"
import { wireLiveJobs } from "./live-jobs-wiring.ts"

let cleanup: Array<() => void> = []
afterEach(() => {
  for (const off of cleanup.splice(0)) off()
})

/** The tracker listeners, counted by a probe subscribed after the wiring. */
function trackerListeners(tracker: ToolCallTracker): number {
  return (tracker as unknown as { listeners: Set<unknown> }).listeners.size
}

function harness() {
  const fake = fakeCore({
    calls: [{ callId: "t1", tool: "Bash", promotable: true }],
    jobs: [fakeJob("j1", "running")],
  })
  const tracker = new ToolCallTracker()
  const stack = new InputCaptureStack()
  const registry: ResolvedCommand[] = []
  const loader = {
    registerHostCommand: (cmd: ResolvedCommand) => {
      registry.push(cmd)
      return true
    },
  }
  const timers: unknown[] = []
  const cleared: unknown[] = []
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  globalThis.setInterval = ((cb: () => void, ms: number) => {
    const handle = realSet(cb, ms)
    timers.push(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    cleared.push(handle)
    realClear(handle)
  }) as typeof clearInterval
  const restore = () => {
    globalThis.setInterval = realSet
    globalThis.clearInterval = realClear
  }
  const footer: string[][] = []
  const wiring = wireLiveJobs({
    agent: {
      agentCore: () => fake.core as never,
      toolCallTracker: () => tracker,
      subscribeEvents: fake.subscribeEvents,
    },
    editor: { captureStack: () => stack },
    loader,
    writeBlock: () => {},
    repaintDecoration: () => {},
    columns: () => 100,
    rows: () => 24,
  })
  wiring.setFooterSink((lines) => footer.push(lines))
  cleanup.push(() => {
    wiring.dispose()
    restore()
  })
  const run = (name: string): Promise<CommandResult> => {
    const cmd = registry.find((c) => c.spec.name === name)
    if (!cmd) throw new Error(`no /${name}`)
    return cmd.invoke({ name, argv: "", rawLine: `/${name}` } as never)
  }
  const text = (result: CommandResult): string =>
    result.kind === "notice" ? (result.lines ?? []).map((l) => stripAnsi(l)).join("\n") : ""
  return { fake, tracker, stack, wiring, timers, cleared, footer, run, text }
}

describe("wireLiveJobs dispose", () => {
  it("leaves no listener, no capture, no timer, and the commands say nothing is there", async () => {
    const h = harness()
    await settle()
    // Up: the event listener, the tracker listener, a footer timer for the running job.
    h.tracker.start("t1", "Bash", { command: "npm test" })
    expect(h.fake.listenerCount()).toBe(1)
    expect(trackerListeners(h.tracker)).toBe(1)
    expect(h.stack.depth()).toBe(1)
    expect(h.timers).toHaveLength(1)
    expect(h.footer.at(-1)?.[0]).toContain("jobs: j1")

    h.wiring.dispose()

    expect(h.fake.listenerCount()).toBe(0)
    expect(trackerListeners(h.tracker)).toBe(0)
    expect(h.stack.depth()).toBe(0)
    expect(h.cleared).toEqual(h.timers)
    expect(h.text(await h.run("bg"))).toBe(NOTHING_TO_PROMOTE_TEXT)
    expect(h.text(await h.run("jobs"))).toBe(NO_JOBS_TEXT)
  })

  it("is safe to call twice", () => {
    const h = harness()
    h.wiring.dispose()
    expect(() => h.wiring.dispose()).not.toThrow()
    expect(h.fake.listenerCount()).toBe(0)
  })

  it("a tracker change after dispose does nothing", () => {
    const h = harness()
    h.wiring.dispose()
    h.tracker.start("t1", "Bash", {})
    expect(h.stack.depth()).toBe(0)
    expect(h.tracker.snapshot().running[0]?.promotable === true).toBe(false)
  })

  it("an event after dispose prints nothing and reads no list", async () => {
    const h = harness()
    await settle()
    const before = h.footer.length
    h.wiring.dispose()
    h.fake.emit({ type: "job_pending", jobIds: ["j1"] })
    await settle()
    expect(h.footer).toHaveLength(before)
  })

  it("with no background provider there is no timer to stop", async () => {
    const fake = fakeCore({ calls: [] })
    const wiring = wireLiveJobs({
      agent: { agentCore: () => fake.core as never, subscribeEvents: fake.subscribeEvents },
      editor: {},
      loader: null,
      writeBlock: () => {},
      repaintDecoration: () => {},
      columns: () => 100,
      rows: () => 24,
    })
    wiring.setFooterSink(() => {})
    await settle()
    expect(fake.listenerCount()).toBe(1)
    wiring.dispose()
    expect(fake.listenerCount()).toBe(0)
  })
})
