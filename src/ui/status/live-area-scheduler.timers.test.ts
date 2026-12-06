/**
 * Timer tests for `LiveAreaScheduler`: the slots share one frame-clock
 * timer, also when `refreshOn` events fire them off-cycle.
 *
 * Regression: `scheduleNext` armed a new timer and did not clear the pending
 * one. Each `refreshOn` event (and each event dropped while a tick was in
 * flight) left one more self-re-arming chain. After 50 events a slot had 51
 * chains and ran its handler 51 times a second until exit. `ma-tps-plugin`
 * (`llm.outputDelta`) and `ma-quota-status-plugin` (`terminal.resize`)
 * trigger it in normal use.
 */

import { describe, expect, it } from "bun:test"

import { EventBus } from "@minimal-agent/core/host/event-bus"

import type { LiveAreaHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { FakeClock, makeSink, makeSlot } from "./live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler } from "./live-area-scheduler.ts"

/** The handler context with the frame time (optional in an older core). */
type SlotCtx = LiveAreaHandlerContext & { nowMs?: number }

/** One slot on a 1 s period that also re-fires on `x.event`. */
function rig(invoke: (ctx: SlotCtx) => Promise<string | null>) {
  const clock = new FakeClock()
  const bus = new EventBus(() => {})
  const slot = makeSlot({ id: "probe", refreshMs: 1000, invoke })
  slot.definition.refreshOn = ["x.event"]
  const sched = new LiveAreaScheduler([slot], makeSink(), {
    bus,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    logger: () => {},
  })
  return { clock, bus, sched }
}

describe("LiveAreaScheduler: one pending timer per slot", () => {
  it("keeps exactly one pending timer after refreshOn events", async () => {
    const { clock, bus, sched } = rig(async () => "row")
    sched.start()
    await clock.tick(10)
    expect(clock.pendingCount()).toBe(1)

    for (let i = 0; i < 50; i++) {
      bus.emit("x.event", {})
      await clock.tick(100)
    }
    expect(clock.pendingCount()).toBe(1)
    sched.stop()
  })

  it("runs the handler once per period when idle, whatever the events before", async () => {
    let runs = 0
    const { clock, bus, sched } = rig(async () => {
      runs++
      return "row"
    })
    sched.start()
    await clock.tick(10)
    for (let i = 0; i < 50; i++) {
      bus.emit("x.event", {})
      await clock.tick(100)
    }
    const before = runs
    await clock.tick(10_000)
    // About 10 periodic runs, not 51 chains x 10.
    expect(runs - before).toBeLessThanOrEqual(11)
    sched.stop()
  })

  it("keeps one pending timer when events arrive while a tick is in flight", async () => {
    let release!: () => void
    let calls = 0
    const { clock, bus, sched } = rig(
      () =>
        new Promise<string | null>((resolve) => {
          calls++
          // The first call stays in flight until released; later calls settle.
          if (calls === 1) release = () => resolve("row")
          else resolve("row")
        }),
    )
    sched.start()
    await clock.tick(0)
    for (let i = 0; i < 20; i++) {
      bus.emit("x.event", {})
      await clock.tick(10)
    }
    release()
    await clock.tick(0)
    expect(clock.pendingCount()).toBe(1)
    sched.stop()
  })

  it("keeps the grid: an event stream does not move the periodic prefetch", async () => {
    const calls: Array<{ at: number; nowMs: number }> = []
    let clockRef: FakeClock | null = null
    const { clock, bus, sched } = rig(async (ctx) => {
      calls.push({ at: clockRef?.now() ?? 0, nowMs: ctx.nowMs ?? -1 })
      return "row"
    })
    clockRef = clock
    sched.start()
    await clock.tick(10)
    calls.length = 0
    // 12 events, 430 ms apart: closer together than the 1 s period. No
    // event lands exactly on a prefetch time (600 mod 1000).
    for (let i = 0; i < 12; i++) {
      bus.emit("x.event", {})
      await clock.tick(430)
    }
    // A periodic call starts 400 ms before its frame. Events do not move it.
    const periodic = calls.filter((c) => c.nowMs - c.at === 400)
    expect(periodic.length).toBeGreaterThanOrEqual(4)
    for (const c of periodic) expect(c.at % 1000).toBe(600)
    for (let i = 1; i < periodic.length; i++) {
      expect((periodic[i]?.nowMs ?? 0) - (periodic[i - 1]?.nowMs ?? 0)).toBe(1000)
    }
    // Each event call renders a whole second, never the future past the next frame.
    for (const c of calls) {
      expect(c.nowMs % 1000).toBe(0)
      expect(c.nowMs - c.at).toBeLessThanOrEqual(400)
    }
    expect(clock.pendingCount()).toBe(1)
    sched.stop()
  })

  it("leaves no pending timer after stop()", async () => {
    const { clock, bus, sched } = rig(async () => "row")
    sched.start()
    await clock.tick(10)
    for (let i = 0; i < 20; i++) {
      bus.emit("x.event", {})
      await clock.tick(100)
    }
    sched.stop()
    expect(clock.pendingCount()).toBe(0)
  })
})
