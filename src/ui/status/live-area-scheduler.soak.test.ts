/**
 * Soak tests of the live area on the frame clock: 3 slots with a random
 * latency, the tool tree with one running call, and a fake editor with the
 * real batch. 10 simulated minutes, seeded. See `live-area-soak.fixtures.ts`.
 */

import { describe, expect, it } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { LEAD_MS } from "../frame-clock.ts"
import { clocksOf, measure, seeded, soakRig } from "./live-area-soak.fixtures.ts"

const SLOTS = 3
const TEN_MINUTES = 600_000

/** Run the rig in steps of 1 s, so the test also sees the state between frames. */
async function runFor(rig: ReturnType<typeof soakRig>, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 1000) await rig.fake.tick(1000)
}

describe("live area soak (frame clock)", () => {
  it("steps every clock by exactly +1, in one paint per second (latency 0-300 ms)", async () => {
    const rig = soakRig({ seed: 42, slots: SLOTS, latency: (r) => Math.floor(r() * 301) })
    const from = rig.fake.now() + 3_000
    await runFor(rig, TEN_MINUTES)
    const stats = measure(rig.editor.paints, SLOTS, from)
    expect(stats).toEqual({ ...stats, skips: 0, repeats: 0, backs: 0, splitPaints: 0 })
    expect(stats.maxPaintsPerSecond).toBe(1)
    expect(stats.paints).toBeGreaterThanOrEqual(595)
    // The clocks move: the last paint is about 600 s after the first.
    const first = clocksOf(rig.editor.paints.find((p) => p.at >= from)!, SLOTS)
    const last = clocksOf(rig.editor.paints.at(-1)!, SLOTS)
    for (const [i, v] of last.entries()) expect(v - (first[i] ?? 0)).toBeGreaterThanOrEqual(595)
    // Each periodic call starts at T - 400 (plus the timer lateness).
    for (const p of rig.frame.prefetches) {
      expect(p.T % 1000).toBe(0)
      expect(p.T - p.at).toBeLessThanOrEqual(LEAD_MS)
      expect(p.T - p.at).toBeGreaterThanOrEqual(LEAD_MS - 20)
    }
    expect(rig.maxInFlight.every((n) => n === 1)).toBe(true)
    rig.stop()
    expect(rig.fake.pendingCount()).toBe(0)
  })

  it("keeps the grid under refreshOn events: <= 1 paint per event and slot, no skip, no back", async () => {
    const bus = new EventBus(() => {})
    const rig = soakRig({
      seed: 7,
      slots: SLOTS,
      latency: (r) => Math.floor(r() * 301),
      refreshOn: ["x.event"],
      bus,
    })
    const rand = seeded(99)
    const from = rig.fake.now() + 3_000
    const eventAt: number[] = []
    // About one event each 3 s, at random times.
    let t = 0
    while (t < TEN_MINUTES) {
      const gap = 200 + Math.floor(rand() * 5_600)
      await rig.fake.tick(gap)
      t += gap
      eventAt.push(rig.fake.now())
      bus.emit("x.event", {})
    }
    const stats = measure(rig.editor.paints, SLOTS, from)
    expect(stats.skips).toBe(0)
    expect(stats.backs).toBe(0)
    expect(stats.repeats).toBe(0)
    // Paints in each 1 s window <= 1 + the events in that window.
    const events = new Map<number, number>()
    for (const at of eventAt)
      events.set(Math.floor(at / 1000), (events.get(Math.floor(at / 1000)) ?? 0) + 1)
    const paints = new Map<number, number>()
    for (const p of rig.editor.paints.filter((x) => x.at >= from)) {
      const sec = Math.floor(p.at / 1000)
      paints.set(sec, (paints.get(sec) ?? 0) + 1)
    }
    // Each event calls all SLOTS slots. Each slot paints at most one time
    // for an event: its event result, or a late result of the frame that
    // the event call made it skip. A paint can land in the next window.
    let extra = 0
    for (const [sec, n] of paints) {
      const near = (events.get(sec) ?? 0) + (events.get(sec - 1) ?? 0)
      expect(n).toBeLessThanOrEqual(1 + SLOTS * near)
      extra += n - 1
    }
    expect(extra).toBeLessThanOrEqual(SLOTS * eventAt.length)
    // Measured (seed 7): far fewer extra paints than events.
    expect(extra).toBeLessThan(eventAt.length / 4)
    // The periodic prefetch stays at -400 mod 1000.
    for (const p of rig.frame.prefetches) expect(p.T - p.at).toBeLessThanOrEqual(LEAD_MS)
    for (const p of rig.frame.prefetches) expect(p.T - p.at).toBeGreaterThanOrEqual(LEAD_MS - 20)
    expect(rig.maxInFlight.every((n) => n === 1)).toBe(true)
    rig.stop()
  })

  it("has no timer when idle (no tool call, no slot)", async () => {
    const rig = soakRig({ seed: 1, slots: 0, latency: () => 0, toolCall: false })
    await rig.fake.tick(10_000)
    expect(rig.fake.pendingCount()).toBe(0)
    expect(rig.frame.isArmed()).toBe(false)
    rig.stop()
  })

  it("overrun (L = 1500 ms): one call in flight, monotonic, a step of 2 at most", async () => {
    const rig = soakRig({ seed: 5, slots: SLOTS, latency: () => 1_500, toolCall: false })
    const from = rig.fake.now() + 5_000
    await runFor(rig, 120_000)
    expect(rig.maxInFlight.every((n) => n === 1)).toBe(true)
    let prev: number[] | null = null
    for (const p of rig.editor.paints.filter((x) => x.at >= from)) {
      const now = clocksOf(p, SLOTS).slice(1)
      if (prev) {
        for (const [i, v] of now.entries()) {
          const d = v - (prev[i] ?? v)
          expect(d).toBeGreaterThanOrEqual(0)
          expect(d).toBeLessThanOrEqual(2)
        }
      }
      prev = now
    }
    rig.stop()
  })
})
