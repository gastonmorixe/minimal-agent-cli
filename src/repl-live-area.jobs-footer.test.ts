/**
 * The jobs footer timer of the live-area REPL starts inside the `try` of
 * `runReplLiveArea`, so its `finally` always stops it: with a running job the
 * timer exists while the REPL runs, and it is cleared when the REPL ends.
 *
 * @module repl-live-area.jobs-footer.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { EditorController } from "./editor-controller.ts"
import { fakeCore, fakeJob, settle } from "./jobs/live-jobs.fixtures.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

class FakeTTYInput extends EventEmitter {
  isTTY = true
  setEncoding(_e: BufferEncoding): this {
    return this
  }
  resume(): this {
    return this
  }
  pause(): this {
    return this
  }
  setRawMode(_v: boolean): this {
    return this
  }
  send(chunk: string): void {
    this.emit("data", chunk)
  }
}

class FakeOutput {
  isTTY = true
  columns = 80
  rows = 24
  write(_chunk: string | Uint8Array): boolean {
    return true
  }
}

const realSet = globalThis.setInterval
const realClear = globalThis.clearInterval
let started: unknown[] = []
let cleared: unknown[] = []

afterEach(() => {
  globalThis.setInterval = realSet
  globalThis.clearInterval = realClear
  started = []
  cleared = []
})

/** Count the one-second timers: only the jobs footer uses that period here. */
function spyTimers(): void {
  globalThis.setInterval = ((cb: () => void, ms: number) => {
    const handle = realSet(cb, ms)
    if (ms === 1000) started.push(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
    if (started.includes(handle)) cleared.push(handle)
    realClear(handle)
  }) as typeof clearInterval
}

async function run(jobs: ReturnType<typeof fakeJob>[] | null) {
  const fake = fakeCore({ jobs })
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as any })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "❯ ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as any,
    output: output as any,
  })
  const agent: ReplAgentLike = {
    pluginLoader: () => null,
    agentCore: () => fake.core as never,
    subscribeEvents: fake.subscribeEvents,
    async *run() {
      return { blocks: [], text: "", stopReason: "end_turn" } as any
    },
  }
  const done = runRepl(agent, {
    output: output as any,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
  })
  // The footer band loads by dynamic import: wait real ticks, not microtasks.
  for (
    let i = 0;
    i < 50 && started.length === 0 && jobs?.some((j) => j.status === "running");
    i++
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  // With no running job nothing is awaited above: give the band the same time.
  await new Promise((resolve) => setTimeout(resolve, 30))
  await settle()
  return {
    fake,
    quit: async () => {
      stdin.send("\x03")
      stdin.send("\x03")
      await done
    },
  }
}

describe("live-area REPL: the jobs footer timer", () => {
  it("runs while a job is active and is cleared when the REPL ends", async () => {
    spyTimers()
    const s = await run([fakeJob("j1", "running")])
    expect(started).toHaveLength(1)
    expect(cleared).toHaveLength(0)
    await s.quit()
    expect(cleared).toEqual(started)
    expect(s.fake.listenerCount()).toBe(0)
  })

  it("never starts with no background provider", async () => {
    spyTimers()
    const s = await run(null)
    expect(started).toHaveLength(0)
    await s.quit()
    expect(s.fake.listenerCount()).toBe(0)
  })

  it("never starts with no active job", async () => {
    spyTimers()
    const s = await run([fakeJob("j1", "done", { settledAt: 10 })])
    expect(started).toHaveLength(0)
    await s.quit()
  })

  it("starts the sink inside the try (the source keeps it after the try opens)", async () => {
    const source = await Bun.file(new URL("./repl-live-area.ts", import.meta.url)).text()
    const tryAt = source.indexOf("\n  try {\n")
    const sinkAt = source.indexOf("jobsUi.setFooterSink(")
    const finallyAt = source.indexOf("jobsUi.dispose()")
    expect(tryAt).toBeGreaterThan(0)
    expect(sinkAt).toBeGreaterThan(tryAt)
    expect(finallyAt).toBeGreaterThan(sinkAt)
  })
})
