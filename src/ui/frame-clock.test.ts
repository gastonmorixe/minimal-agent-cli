/**
 * The frame clock on a fake clock: a wall-aligned grid, one timer, no drift,
 * no burst after a stall, no timer when idle.
 */

import { describe, expect, it } from "bun:test"
import {
  ERROR_DEDUPE_WINDOW_MS,
  FrameClock,
  type FrameClockErrorSource,
  floorSec,
  LEAD_MS,
  MAX_PERIOD_MS,
  MAX_TIMER_MS,
  OFFSET_MS,
  periodOf,
  timerDelay,
} from "./frame-clock.ts"
import { FakeClock } from "./status/live-area-scheduler.fixtures.ts"

/** A seeded PRNG (mulberry32), so each run is the same. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function rig(opts: { start: number; lateness?: () => number }) {
  const fake = new FakeClock(opts)
  let batches = 0
  let depth = 0
  const clock = new FrameClock({
    now: fake.now,
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    batch: (fn) => {
      batches++
      depth++
      try {
        fn()
      } finally {
        depth--
      }
    },
  })
  return { fake, clock, batches: () => batches, depth: () => depth }
}

describe("FrameClock", () => {
  it("commits on whole seconds at T+5, with a random start phase", async () => {
    const rand = seeded(7)
    const start = 1_700_000_000_000 + Math.floor(rand() * 1000)
    const { fake, clock } = rig({ start })
    const seen: Array<{ T: number; at: number }> = []
    clock.subscribe({ periodMs: 1000, commit: (T) => seen.push({ T, at: fake.now() }) })
    await fake.tick(10_000)
    expect(seen.length).toBe(10)
    expect(seen[0]?.T).toBe(floorSec(start) + 1000)
    for (const [i, s] of seen.entries()) {
      expect(s.T % 1000).toBe(0)
      expect(s.at).toBe(s.T + OFFSET_MS)
      if (i > 0) expect(s.T - (seen[i - 1]?.T ?? 0)).toBe(1000)
    }
  })

  it("prefetches at T-400 and commits at T+5, with lateness", async () => {
    const rand = seeded(11)
    const start = 1_700_000_000_000 + 123
    const { fake, clock } = rig({ start, lateness: () => Math.floor(rand() * 51) })
    const pre: Array<{ T: number; at: number }> = []
    const com: Array<{ T: number; at: number }> = []
    clock.subscribe({
      periodMs: 1000,
      prefetch: (T) => pre.push({ T, at: fake.now() }),
      commit: (T) => com.push({ T, at: fake.now() }),
    })
    await fake.tick(60_000)
    expect(com.length).toBeGreaterThanOrEqual(59)
    for (const [i, c] of com.entries()) {
      expect(c.T % 1000).toBe(0)
      expect(c.at - c.T).toBeGreaterThanOrEqual(OFFSET_MS)
      expect(c.at - c.T).toBeLessThanOrEqual(OFFSET_MS + 50)
      if (i > 0) expect(c.T - (com[i - 1]?.T ?? 0)).toBe(1000)
    }
    for (const p of pre) {
      expect(p.T - p.at).toBeLessThanOrEqual(LEAD_MS)
      expect(p.T - p.at).toBeGreaterThanOrEqual(LEAD_MS - 50)
    }
    // Each committed frame after the first had its prefetch before it.
    const preT = new Set(pre.map((p) => p.T))
    for (const c of com.slice(1)) expect(preT.has(c.T)).toBe(true)
  })

  it("does not burst or double tick after a 2.5 s stall", async () => {
    const start = 1_700_000_000_000 + 640
    const { fake, clock } = rig({ start, lateness: () => 3 })
    const com: number[] = []
    clock.subscribe({ periodMs: 1000, commit: (T) => com.push(T) })
    await fake.tick(3_000)
    const before = com.length
    fake.stall(2_500)
    await fake.tick(1)
    // One commit for the stall, with the latest boundary.
    expect(com.length).toBe(before + 1)
    const last = com[com.length - 1] ?? 0
    expect(last).toBe(floorSec(fake.now() - OFFSET_MS))
    await fake.tick(5_000)
    const after = com.slice(before)
    for (let i = 1; i < after.length; i++) expect((after[i] ?? 0) - (after[i - 1] ?? 0)).toBe(1000)
    // Strictly growing: no frame twice.
    expect(new Set(com).size).toBe(com.length)
    expect(fake.pendingCount()).toBe(1)
  })

  it("runs all commits of one boundary in one batch", async () => {
    const { fake, clock, batches, depth } = rig({ start: 1_700_000_000_250 })
    const inBatch: boolean[] = []
    for (let i = 0; i < 3; i++) {
      clock.subscribe({ periodMs: 1000, commit: () => inBatch.push(depth() > 0) })
    }
    await fake.tick(1_000)
    expect(inBatch).toEqual([true, true, true])
    expect(batches()).toBe(1)
  })

  it("keeps sub-second periods on the same aligned grid", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_333 })
    const fast: number[] = []
    const slow: number[] = []
    clock.subscribe({ periodMs: 500, commit: (T) => fast.push(T) })
    clock.subscribe({ periodMs: 1000, commit: (T) => slow.push(T) })
    await fake.tick(3_000)
    expect(fast.every((T) => T % 500 === 0)).toBe(true)
    for (const T of slow) expect(fast).toContain(T)
    expect(fast.length).toBe(6)
  })

  it("has no timer when idle, and one timer at the earliest due time", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_100 })
    expect(fake.pendingCount()).toBe(0)
    const off = clock.subscribe({ periodMs: 5_000, prefetch: () => {}, commit: () => {} })
    expect(fake.pendingCount()).toBe(1)
    expect(fake.pendingTimes()).toEqual([1_700_000_005_000 - LEAD_MS])
    const off2 = clock.subscribe({ periodMs: 1000, commit: () => {} })
    expect(fake.pendingTimes()).toEqual([1_700_000_001_000 + OFFSET_MS])
    off2()
    off()
    expect(fake.pendingCount()).toBe(0)
    expect(clock.isArmed()).toBe(false)
    await fake.tick(10_000)
    expect(fake.pendingCount()).toBe(0)
  })

  it("renderNow floors the real time to the second", () => {
    const { clock } = rig({ start: 1_700_000_000_999 })
    expect(clock.renderNow()).toBe(1_700_000_000_000)
  })

  it("keeps the clock running when a subscriber throws", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_000 })
    const ok: number[] = []
    clock.subscribe({
      periodMs: 1000,
      commit: () => {
        throw new Error("boom")
      },
    })
    clock.subscribe({ periodMs: 1000, commit: (T) => ok.push(T) })
    await fake.tick(3_000)
    expect(ok.length).toBe(3)
  })

  for (const step of [-10_000, -60_000, -3_600_000]) {
    it(`re-bases after a wall step of ${step / 1000} s: commits resume in 1 period`, async () => {
      const { fake, clock } = rig({ start: 1_700_000_000_100 })
      const com: Array<{ T: number; at: number }> = []
      const rebases: number[] = []
      const pre: number[] = []
      clock.subscribe({
        periodMs: 1000,
        prefetch: (T) => pre.push(T),
        commit: (T) => com.push({ T, at: fake.now() }),
        rebase: (T) => rebases.push(T),
      })
      await fake.tick(3_000)
      fake.jumpWall(step)
      const n0 = com.length
      await fake.tick(1_100)
      const after = com.slice(n0)
      expect(after.length).toBeGreaterThanOrEqual(1)
      expect(rebases.length).toBe(1)
      // The first commit after the step is the re-base boundary.
      expect(after[0]?.T).toBe(rebases[0])
      expect(after[0]?.T).toBe(floorSec(after[0]?.at ?? 0))
      // Then whole seconds, +1 each, with the prefetches.
      await fake.tick(5_000)
      const later = com.slice(n0)
      for (let i = 1; i < later.length; i++) {
        expect((later[i]?.T ?? 0) - (later[i - 1]?.T ?? 0)).toBe(1000)
      }
      expect(pre.filter((T) => T > (rebases[0] ?? 0)).length).toBeGreaterThanOrEqual(5)
      expect(rebases.length).toBe(1)
      expect(fake.pendingCount()).toBe(1)
    })
  }

  it("re-bases a 125 ms spinner after a -30 s step: frames resume at once", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_100 })
    const com: number[] = []
    clock.subscribe({ periodMs: 125, commit: (T) => com.push(T) })
    await fake.tick(2_000)
    fake.jumpWall(-30_000)
    const n0 = com.length
    await fake.tick(1_000)
    expect(com.length - n0).toBeGreaterThanOrEqual(7)
  })

  it("does not re-base on a small step back (less than one period)", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_100 })
    const com: number[] = []
    let rebases = 0
    clock.subscribe({ periodMs: 1000, commit: (T) => com.push(T), rebase: () => rebases++ })
    await fake.tick(2_950)
    fake.jumpWall(-300)
    await fake.tick(3_000)
    expect(rebases).toBe(0)
    for (let i = 1; i < com.length; i++) expect((com[i] ?? 0) - (com[i - 1] ?? 0)).toBe(1000)
  })

  // A step back of less than two periods: at the next run the floored
  // `lastDue` is one period below `lastCommitT`. A rule of one period does
  // not re-base there, and the slot freezes for up to two periods. (The
  // clock sees a step only at its next run, one period later in monotonic
  // time. A step of less than one period is past at that run. The slot
  // scheduler covers that case for event paints.)
  for (const [p, step] of [
    [60_000, -100_000],
    [MAX_PERIOD_MS, -5_400_000],
  ] as const) {
    it(`re-bases a ${p / 1000} s period after a ${step / 1000} s step, in one period`, async () => {
      const { fake, clock } = rig({ start: 1_700_000_000_100 })
      const com: Array<{ T: number; at: number }> = []
      const rebases: number[] = []
      clock.subscribe({
        periodMs: p,
        prefetch: () => {},
        commit: (T) => com.push({ T, at: fake.now() }),
        rebase: (T) => rebases.push(T),
      })
      await fake.tick(2 * p + 3_000)
      fake.jumpWall(step)
      const n0 = com.length
      // The clock sees the step at its next armed run: at most one period.
      await fake.tick(p + 1_000)
      expect(rebases.length).toBe(1)
      const after = com.slice(n0)
      expect(after[0]?.T).toBe(rebases[0])
      // The re-base commits the latest boundary of the new wall time.
      expect(after[0]?.T).toBe(Math.floor(((after[0]?.at ?? 0) - OFFSET_MS) / p) * p)
    })
  }

  it("does not re-base a 125 ms spinner on sub-second slews and -200 ms steps", async () => {
    const { fake, clock } = rig({ start: 1_700_000_000_100 })
    const com: number[] = []
    let rebases = 0
    clock.subscribe({ periodMs: 125, commit: (T) => com.push(T), rebase: () => rebases++ })
    await fake.tick(1_000)
    for (let i = 0; i < 20; i++) {
      fake.jumpWall(-200)
      await fake.tick(310)
      fake.jumpWall(-60)
      await fake.tick(330)
      fake.jumpWall(-60)
      await fake.tick(360)
    }
    expect(rebases).toBe(0)
    // The spinner continues: about 6 frames in each 1 s.
    expect(com.length).toBeGreaterThanOrEqual(20 * 5)
  })

  it("clamps a huge, infinite or NaN period and the timer delay", async () => {
    expect(periodOf({ periodMs: Number.POSITIVE_INFINITY })).toBe(MAX_PERIOD_MS)
    expect(periodOf({ periodMs: 1e10 })).toBe(MAX_PERIOD_MS)
    expect(periodOf({ periodMs: Number.NaN })).toBe(1000)
    expect(periodOf({ periodMs: 0 })).toBe(1)
    expect(timerDelay(Number.NaN)).toBe(1000)
    expect(timerDelay(1e12)).toBe(MAX_TIMER_MS)
    expect(timerDelay(-5)).toBe(0)
    for (const periodMs of [1e10, Number.POSITIVE_INFINITY, Number.NaN]) {
      const fake = new FakeClock({ start: 1_700_000_000_100 })
      let arms = 0
      const delays: number[] = []
      const clock = new FrameClock({
        now: fake.now,
        setTimeout: (cb, ms) => {
          arms++
          delays.push(ms)
          return fake.setTimeout(cb, ms)
        },
        clearTimeout: fake.clearTimeout,
      })
      clock.subscribe({ periodMs, prefetch: () => {}, commit: () => {} })
      await fake.tick(300)
      expect(arms).toBeLessThanOrEqual(2)
      for (const d of delays) expect(Number.isFinite(d) && d >= 0 && d <= MAX_TIMER_MS).toBe(true)
      clock.stop()
    }
  })

  it("keeps the prefetches of a run when the batch repaint throws", async () => {
    const fake = new FakeClock({ start: 1_700_000_000_100 })
    let throwOnce = false
    let escaped = 0
    const errors: FrameClockErrorSource[] = []
    const clock = new FrameClock({
      now: fake.now,
      setTimeout: (cb, ms) =>
        fake.setTimeout(() => {
          try {
            cb()
          } catch {
            escaped++
          }
        }, ms),
      clearTimeout: fake.clearTimeout,
      batch: (fn) => {
        fn()
        if (throwOnce) {
          throwOnce = false
          throw new Error("repaint")
        }
      },
      onError: (_err, source) => errors.push(source),
    })
    const pre: number[] = []
    clock.subscribe({ periodMs: 1000, prefetch: (T) => pre.push(T), commit: () => {} })
    await fake.tick(2_000)
    // A stall: the next run has a commit and a prefetch.
    fake.stall(1_550)
    throwOnce = true
    const p0 = pre.length
    await fake.tick(1)
    expect(escaped).toBe(0)
    expect(pre.length - p0).toBe(1)
    expect(errors).toEqual(["batch"])
    expect(clock.isArmed()).toBe(true)
  })

  it("reports each different subscriber error one time to onError", async () => {
    const fake = new FakeClock({ start: 1_700_000_000_000 })
    const errors: Array<{ source: FrameClockErrorSource; msg: string }> = []
    const clock = new FrameClock({
      now: fake.now,
      setTimeout: fake.setTimeout,
      clearTimeout: fake.clearTimeout,
      onError: (err, source) => errors.push({ source, msg: (err as Error).message }),
    })
    clock.subscribe({
      periodMs: 1000,
      commit: () => {
        throw new Error("boom")
      },
      prefetch: () => {
        throw new Error("pre")
      },
    })
    await fake.tick(5_000)
    expect(errors).toEqual([
      { source: "commit", msg: "boom" },
      { source: "prefetch", msg: "pre" },
    ])
  })

  it("reports an error again after the dedupe window, also after 32 errors", async () => {
    const fake = new FakeClock({ start: 1_700_000_000_000 })
    const errors: string[] = []
    const clock = new FrameClock({
      now: fake.now,
      setTimeout: fake.setTimeout,
      clearTimeout: fake.clearTimeout,
      onError: (err) => errors.push((err as Error).message),
    })
    let n = 0
    clock.subscribe({
      periodMs: 1000,
      commit: () => {
        // 40 different errors, then the same error on each frame.
        n++
        throw new Error(n <= 40 ? `e${n}` : "late")
      },
    })
    await fake.tick(60_000)
    // The cap stops the reports in the first window.
    expect(errors.length).toBe(32)
    expect(errors.includes("late")).toBe(false)
    await fake.tick(ERROR_DEDUPE_WINDOW_MS)
    // A new window: the clock reports the error again, one time.
    expect(errors.filter((m) => m === "late").length).toBe(1)
    await fake.tick(ERROR_DEDUPE_WINDOW_MS)
    expect(errors.filter((m) => m === "late").length).toBe(2)
  })
})
