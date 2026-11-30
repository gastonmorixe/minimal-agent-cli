/**
 * The compact gate holds the REPL while a compact job runs, and only a user
 * abort reaches `AgentCore.abortCompact()`.
 *
 * @module repl-compact-gate.test
 */

import { describe, expect, it } from "bun:test"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { AbortBus } from "./bus/abort-bus.ts"
import { CompactGate, type CompactJobCore, compactStatusLabel } from "./repl-compact-gate.ts"

/** A fake core job: `compacting` is set by the test. */
function fakeCore(): CompactJobCore & { compactingNow: boolean; aborts: number } {
  const core = {
    compactingNow: false,
    aborts: 0,
    get compacting() {
      return core.compactingNow
    },
    abortCompact() {
      if (!core.compactingNow) return false
      core.aborts++
      return true
    },
    whenCompactIdle: () => Promise.resolve(),
  }
  return core
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeGate(opts: { core?: CompactJobCore | null; queued?: () => number } = {}) {
  const abortBus = new AbortBus()
  const statusBus = new StatusBus()
  let changes = 0
  let starts = 0
  let ends = 0
  const gate = new CompactGate({
    core: () => opts.core ?? null,
    abortBus,
    turnRunning: () => false,
    statusBus,
    queuedCount: opts.queued ?? (() => 0),
    notifyWorkStart: () => {
      starts++
    },
    notifyWorkEnd: () => {
      ends++
    },
    onChange: () => {
      changes++
    },
    pollMs: 5,
  })
  return {
    gate,
    abortBus,
    statusBus,
    counts: () => ({ changes, starts, ends }),
  }
}

describe("CompactGate", () => {
  it("active() is true during a local run, false after", async () => {
    const { gate, counts } = makeGate()
    const d = deferred()
    expect(gate.active()).toBe(false)
    const job = gate.run(() => d.promise)
    expect(gate.active()).toBe(true)
    d.resolve()
    await job
    expect(gate.active()).toBe(false)
    expect(counts()).toMatchObject({ starts: 1, ends: 1 })
    expect(counts().changes).toBeGreaterThan(0)
  })

  it("active() is true while the core holds a compact job", () => {
    const core = fakeCore()
    const { gate } = makeGate({ core })
    expect(gate.active()).toBe(false)
    core.compactingNow = true
    expect(gate.active()).toBe(true)
  })

  it("a user abort on the bus calls abortCompact()", async () => {
    const core = fakeCore()
    const { gate, abortBus } = makeGate({ core })
    const d = deferred()
    core.compactingNow = true
    const job = gate.run(() => d.promise)
    expect(abortBus.requestAbort({ kind: "user-key", key: "Esc" })).toBe(true)
    expect(core.aborts).toBe(1)
    core.compactingNow = false
    d.resolve()
    await job
  })

  it("a programmatic abort (Alt+M) never aborts the compact", async () => {
    const core = fakeCore()
    const { gate, abortBus } = makeGate({ core })
    const d = deferred()
    core.compactingNow = true
    const job = gate.run(() => d.promise)
    abortBus.requestAbort({ kind: "programmatic", tag: "mode-interrupt" })
    expect(core.aborts).toBe(0)
    expect(gate.active()).toBe(true)
    core.compactingNow = false
    d.resolve()
    await job
  })

  it("abort() with no job returns false", () => {
    const core = fakeCore()
    const { gate } = makeGate({ core })
    expect(gate.abort()).toBe(false)
    expect(core.aborts).toBe(0)
  })

  it("whenIdle() waits for the local job and for the core job", async () => {
    const core = fakeCore()
    const { gate } = makeGate({ core })
    const d = deferred()
    const job = gate.run(() => d.promise)
    let idle = false
    const wait = gate.whenIdle().then(() => {
      idle = true
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(idle).toBe(false)
    core.compactingNow = true
    d.resolve()
    await job
    await new Promise((r) => setTimeout(r, 20))
    expect(idle).toBe(false)
    core.compactingNow = false
    await wait
    expect(idle).toBe(true)
  })

  it("whenIdle() resolves at once when idle", async () => {
    const { gate } = makeGate()
    await gate.whenIdle()
    expect(gate.active()).toBe(false)
  })

  it("whenIdle() does not reject when the job fails", async () => {
    const { gate } = makeGate()
    const job = gate.run(() => Promise.reject(new Error("boom")))
    await gate.whenIdle()
    await expect(job).rejects.toThrow("boom")
  })

  it("status row shows the queued count and clears at the end", async () => {
    let queued = 0
    const { gate, statusBus } = makeGate({ queued: () => queued })
    const d = deferred()
    const job = gate.run(() => d.promise)
    expect(statusBus.current()).toBe("Compacting context")
    queued = 2
    gate.refresh()
    expect(statusBus.current()).toBe("Compacting context · 2 queued")
    d.resolve()
    await job
    expect(statusBus.current()).toBeNull()
  })

  it("compactStatusLabel()", () => {
    expect(compactStatusLabel(0)).toBe("Compacting context")
    expect(compactStatusLabel(3)).toBe("Compacting context · 3 queued")
  })

  it("dispose() stops the bus listener", () => {
    const core = fakeCore()
    const { gate, abortBus } = makeGate({ core })
    gate.dispose()
    core.compactingNow = true
    abortBus.beginTurn()
    abortBus.requestAbort({ kind: "user-key", key: "Ctrl+C" })
    expect(core.aborts).toBe(0)
  })
})
