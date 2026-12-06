/**
 * Adversarial tests of the live area on the frame clock: wall-clock steps,
 * event storms, slow and hung handlers, late timers, huge periods and throws.
 * They are the must-pass scenarios of the A21 review
 * (`research/live-clock/ADVERSARIAL.md`) and the failed scenarios of the
 * A22 review (`research/live-clock/REVIEW-cli.md`). All run on a fake clock.
 */

import { describe, expect, it } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { FrameClock, type FrameSubscriber, floorSec, floorTo, OFFSET_MS } from "../frame-clock.ts"
import { FakeClock, makeSlot } from "./live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler, slotPeriodMs } from "./live-area-scheduler.ts"
import { clocksOf, type SoakCtx, SoakEditor, seeded, soakRig } from "./live-area-soak.fixtures.ts"

const T0 = 1_700_000_000_000

/** A frame clock that counts its commits and its own timers. */
class CountingClock extends FrameClock {
  readonly commits: number[] = []
  /** The timers of this clock that are armed now. */
  readonly armed = new Set<unknown>()
  arms = 0

  constructor(fake: FakeClock, batch: (fn: () => void) => void) {
    super({
      now: fake.now,
      setTimeout: (cb, ms) => {
        this.arms++
        const h = fake.setTimeout(() => {
          this.armed.delete(h)
          cb()
        }, ms)
        this.armed.add(h)
        return h
      },
      clearTimeout: (h) => {
        this.armed.delete(h)
        fake.clearTimeout(h)
      },
      batch,
    })
  }

  override subscribe(sub: FrameSubscriber): () => void {
    return super.subscribe({
      ...sub,
      commit: (T) => {
        this.commits.push(T)
        sub.commit(T)
      },
    })
  }
}

/** A slot handler: gets the context and the fake clock. */
type Invoke = (ctx: SoakCtx, fake: FakeClock) => Promise<string | null>

interface SlotOpts {
  id?: string
  invoke: Invoke
  refreshOn?: string[]
  timeoutMs?: number
  refreshMs?: number
}

/** One scheduler with its own clock, a real batch, and an event bus. */
function rig(opts: { start?: number; slot: SlotOpts }) {
  const fake = new FakeClock({ start: opts.start ?? T0 + 100 })
  const editor = new SoakEditor(fake.now)
  const clock = new CountingClock(fake, (fn) => editor.batch(fn))
  const bus = new EventBus(() => {})
  const slot = makeSlot({
    id: opts.slot.id ?? "a",
    refreshMs: opts.slot.refreshMs ?? 1000,
    timeoutMs: opts.slot.timeoutMs ?? 5000,
    invoke: (ctx) => opts.slot.invoke(ctx as SoakCtx, fake),
  })
  if (opts.slot.refreshOn) slot.definition.refreshOn = opts.slot.refreshOn
  const sched = new LiveAreaScheduler([slot], editor, {
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    now: fake.now,
    frameClock: clock,
    logger: () => {},
    bus,
  })
  sched.start()
  return { fake, editor, clock, bus, sched }
}

/**
 * A handler that shows `a=<seconds of ctx.nowMs since T0>` after the latency
 * `lat(n)` of call `n`. A negative latency: the call never resolves.
 */
function nowSlot(lat: (n: number) => number, calls: number[] = []): Invoke {
  let n = 0
  return (ctx, fake) =>
    new Promise((resolve) => {
      const T = ctx.nowMs ?? fake.now()
      calls.push(T)
      const ms = lat(n++)
      if (ms < 0) return
      fake.setTimeout(() => resolve(`a=${(T - T0) / 1000}`), ms)
    })
}

interface Shown {
  /** The wall time of the paint, ms since T0. */
  wall: number
  /** The shown value: seconds since T0. */
  v: number
}

/** The values of slot `a` in the paints. */
function shown(paints: SoakEditor["paints"]): Shown[] {
  const out: Shown[] = []
  for (const p of paints) {
    const m = /a=(-?[\d.]+)/.exec(p.footer.join("|"))
    if (m) out.push({ wall: p.at - T0, v: Number(m[1]) })
  }
  return out
}

function nonDecreasing(v: readonly number[]): boolean {
  return v.every((x, i) => i === 0 || x >= (v[i - 1] ?? x))
}

function maxStep(v: readonly number[]): number {
  let m = 0
  for (let i = 1; i < v.length; i++) m = Math.max(m, (v[i] ?? 0) - (v[i - 1] ?? 0))
  return m
}

/** Advance to the next wall time with `wall % 1000 === off`. */
async function toPhase(fake: FakeClock, off: number): Promise<void> {
  const w = fake.now()
  const target = Math.ceil((w - off + 1) / 1000) * 1000 + off
  await fake.tick(target - w)
}

describe("live area adversarial (A21 must-pass)", () => {
  it("1. wall -60 s: a commit and the slot text within 1.1 s, no freeze", async () => {
    const r = rig({ slot: { invoke: nowSlot(() => 50) } })
    await r.fake.tick(3_000)
    expect(shown(r.editor.paints).map((x) => x.v)).toEqual([0, 1, 2, 3])
    r.fake.jumpWall(-60_000)
    const c0 = r.clock.commits.length
    const n0 = r.editor.paints.length
    await r.fake.tick(1_100)
    expect(r.clock.commits.length - c0).toBeGreaterThanOrEqual(1)
    const after = shown(r.editor.paints.slice(n0))
    expect(after.length).toBeGreaterThanOrEqual(1)
    // The value is the new wall second: the clock steps back one time.
    for (const x of after) expect(x.v * 1000).toBe(floorSec(x.wall))
    await r.fake.tick(5_000)
    const later = shown(r.editor.paints.slice(n0)).map((x) => x.v)
    expect(nonDecreasing(later)).toBe(true)
    expect(maxStep(later)).toBe(1)
    expect(later.length).toBeGreaterThanOrEqual(6)
    r.sched.stop()
  })

  it("2. wall +1 h with a held result: the old text never shows, the new T in 1.1 s", async () => {
    const r = rig({ slot: { invoke: nowSlot(() => 50) } })
    await r.fake.tick(2_000)
    // T-200: the prefetch result for T is held.
    await toPhase(r.fake, 800)
    const held = Math.ceil((r.fake.now() - T0) / 1000)
    const stepAt = r.fake.now() - T0 + 3_600_000
    r.fake.jumpWall(3_600_000)
    const n0 = r.editor.paints.length
    await r.fake.tick(1_500)
    const after = shown(r.editor.paints.slice(n0))
    expect(after.filter((x) => x.v === held && x.wall >= held * 1000 + 2_000)).toEqual([])
    const fresh = after.find((x) => x.v >= held + 3_600)
    expect(fresh).toBeDefined()
    expect((fresh?.wall ?? 0) - stepAt).toBeLessThanOrEqual(1_100)
    r.sched.stop()
  })

  it("3. event at T-200: ctx.nowMs = T, the result paints at T+5, not before", async () => {
    const calls: number[] = []
    const r = rig({ slot: { invoke: nowSlot(() => 30, calls), refreshOn: ["e"] } })
    await r.fake.tick(2_000)
    await toPhase(r.fake, 800)
    const T = r.fake.now() + 200
    const n0 = r.editor.paints.length
    r.bus.emit("e", {})
    await r.fake.tick(150)
    expect(r.editor.paints.length).toBe(n0)
    await r.fake.tick(100)
    expect(calls.at(-1)).toBe(T)
    const first = shown(r.editor.paints.slice(n0))[0]
    expect(first).toEqual({ wall: T - T0 + OFFSET_MS, v: (T - T0) / 1000 })
    r.sched.stop()
  })

  it("4. event at T+2: ctx.nowMs = T, it paints at once, the commit does not go back", async () => {
    const calls: number[] = []
    const r = rig({ slot: { invoke: nowSlot(() => 0, calls), refreshOn: ["e"] } })
    await r.fake.tick(2_000)
    await toPhase(r.fake, 2)
    const T = r.fake.now() - 2
    const n0 = r.editor.paints.length
    r.bus.emit("e", {})
    await r.fake.tick(0)
    expect(calls.at(-1)).toBe(T)
    const now = shown(r.editor.paints.slice(n0))
    expect(now).toEqual([{ wall: T - T0 + 2, v: (T - T0) / 1000 }])
    await r.fake.tick(500)
    const seq = shown(r.editor.paints.slice(n0 - 1)).map((x) => x.v)
    expect(nonDecreasing(seq)).toBe(true)
    expect(seq.at(-1)).toBe((T - T0) / 1000)
    r.sched.stop()
  })

  it("5. 60 s of random events (20/s) with latency 0-1500 ms: whole seconds, never down", async () => {
    const rand = seeded(42)
    const r = rig({
      slot: { invoke: nowSlot(() => Math.floor(rand() * 1_500)), refreshOn: ["e"] },
    })
    for (let i = 0; i < 1_200; i++) {
      if (rand() < 0.5) r.bus.emit("e", {})
      await r.fake.tick(Math.floor(rand() * 100))
    }
    const v = shown(r.editor.paints).map((x) => x.v)
    expect(v.length).toBeGreaterThanOrEqual(40)
    expect(v.every((x) => Number.isInteger(x))).toBe(true)
    expect(nonDecreasing(v)).toBe(true)
    r.sched.stop()
  })

  it("6. slow handler (1300 ms): never down, one skip per slow call, then on time", async () => {
    const r = rig({ slot: { invoke: nowSlot((n) => (n >= 3 && n <= 5 ? 1_300 : 50)) } })
    await r.fake.tick(12_000)
    const s = shown(r.editor.paints)
    const v = s.map((x) => x.v)
    expect(nonDecreasing(v)).toBe(true)
    expect(maxStep(v)).toBeLessThanOrEqual(2)
    const last = s.at(-1)
    expect(last?.wall).toBe((last?.v ?? 0) * 1000 + OFFSET_MS)
    r.sched.stop()
  })

  it("7. a call never resolves (timeout 4 s): the slot is free, one clock timer at most", async () => {
    const r = rig({ slot: { invoke: nowSlot((n) => (n === 1 ? -1 : 50)), timeoutMs: 4_000 } })
    let maxTimers = 0
    for (let i = 0; i < 100; i++) {
      await r.fake.tick(100)
      maxTimers = Math.max(maxTimers, r.clock.armed.size)
    }
    expect(maxTimers).toBe(1)
    const v = shown(r.editor.paints).map((x) => x.v)
    expect(v.at(-1)).toBeGreaterThanOrEqual(8)
    expect(nonDecreasing(v)).toBe(true)
    r.sched.stop()
  })

  it("8. storm: 20 events in one tick give 2 calls; 100 events/s keep 5 commits in 5 s", async () => {
    const calls: number[] = []
    const r = rig({ slot: { invoke: nowSlot(() => 30, calls), refreshOn: ["bgjob.didExit"] } })
    await r.fake.tick(2_000)
    await toPhase(r.fake, 300)
    const k0 = calls.length
    const n0 = r.editor.paints.length
    for (let i = 0; i < 20; i++) r.bus.emit("bgjob.didExit", {})
    await r.fake.tick(200)
    expect(calls.length - k0).toBeLessThanOrEqual(2)
    expect(r.editor.paints.length - n0).toBeLessThanOrEqual(2)
    const c0 = r.clock.commits.length
    for (let i = 0; i < 500; i++) {
      r.bus.emit("bgjob.didExit", {})
      await r.fake.tick(10)
    }
    expect(r.clock.commits.length - c0).toBe(5)
    r.sched.stop()
  })

  it("9. one run with the controller and 3 slots gives exactly 1 editor repaint", async () => {
    const r = soakRig({
      seed: 9,
      slots: 3,
      latency: (x) => Math.floor(x() * 300),
      lateness: () => 0,
    })
    await r.fake.tick(4_000)
    const n0 = r.editor.paints.length
    const B = floorSec(r.fake.now()) + 1_000
    await r.fake.tick(B + 10 - r.fake.now())
    expect(r.editor.paints.length - n0).toBe(1)
    expect(clocksOf(r.editor.paints.at(-1)!, 3).every((x) => Number.isFinite(x))).toBe(true)
    r.stop()
  })

  it("10. idle: after stop() or the last unsubscribe, no timer", async () => {
    const fake = new FakeClock({ start: T0 + 100 })
    const clock = new CountingClock(fake, (fn) => fn())
    const off = clock.subscribe({ periodMs: 250, commit: () => {} })
    await fake.tick(1_000)
    off()
    expect(clock.isArmed()).toBe(false)
    expect(fake.pendingCount()).toBe(0)
    clock.subscribe({ periodMs: 1000, prefetch: () => {}, commit: () => {} })
    clock.stop()
    expect(clock.isArmed()).toBe(false)
    expect(fake.pendingCount()).toBe(0)
    const r = rig({ slot: { invoke: nowSlot(() => 50) } })
    await r.fake.tick(2_000)
    r.sched.stop()
    await r.fake.tick(100)
    expect(r.clock.isArmed()).toBe(false)
    expect(r.fake.pendingCount()).toBe(0)
  })

  it("11. a period of 1e10, Infinity or NaN: at most 2 arms in 300 ms", async () => {
    for (const periodMs of [1e10, Number.POSITIVE_INFINITY, Number.NaN]) {
      const fake = new FakeClock({ start: T0 + 100 })
      const clock = new CountingClock(fake, (fn) => fn())
      clock.subscribe({ periodMs, prefetch: () => {}, commit: () => {} })
      await fake.tick(300)
      expect(clock.arms).toBeLessThanOrEqual(2)
      clock.stop()
    }
    // The scheduler clamps a slot period too (JSON `1e999` is Infinity).
    for (const ms of [Number.POSITIVE_INFINITY, 1e10, 3e9]) expect(slotPeriodMs(ms)).toBe(3_600_000)
    expect(slotPeriodMs(Number.NaN)).toBe(60_000)
    const r = rig({ slot: { invoke: nowSlot(() => 10), refreshMs: Number.POSITIVE_INFINITY } })
    await r.fake.tick(300)
    expect(r.clock.arms).toBeLessThanOrEqual(2)
    r.sched.stop()
  })

  it("12. start at T-200 with a cold 700 ms call: frame T shows T, then T+1000 on time", async () => {
    const r = rig({ start: T0 + 800, slot: { invoke: nowSlot((n) => (n === 0 ? 700 : 50)) } })
    await r.fake.tick(2_300)
    const s = shown(r.editor.paints)
    expect(s[0]?.v).toBe(1)
    expect(s[0]?.wall).toBeGreaterThanOrEqual(1_000)
    expect(s[0]?.wall).toBeLessThanOrEqual(1_600)
    expect(s.slice(1)).toEqual([
      { wall: 2_000 + OFFSET_MS, v: 2 },
      { wall: 3_000 + OFFSET_MS, v: 3 },
    ])
    r.sched.stop()
  })
})

/** The tree time of a paint, in seconds (`· 12s`). `NaN` when none. */
function treeSeconds(p: SoakEditor["paints"][number]): number {
  return clocksOf(p, 0)[0] ?? Number.NaN
}

describe("live area adversarial (A22 review)", () => {
  it("S2 wall -10 s: frames resume at once and a refreshOn result shows", async () => {
    // The event changes the state of the handler (a job exits).
    let exited = false
    const inv = nowSlot(() => 50)
    const r = rig({
      slot: {
        invoke: async (ctx, fake) => `${await inv(ctx, fake)}${exited ? " EXITED" : ""}`,
        refreshOn: ["e"],
      },
    })
    await r.fake.tick(5_000)
    r.fake.jumpWall(-10_000)
    const n0 = r.editor.paints.length
    await r.fake.tick(3_000)
    expect(r.editor.paints.length - n0).toBeGreaterThanOrEqual(2)
    // An event between two frames: its result paints at once.
    await toPhase(r.fake, 100)
    const n1 = r.editor.paints.length
    exited = true
    r.bus.emit("e", {})
    await r.fake.tick(200)
    const ev = r.editor.paints.slice(n1)
    expect(ev.length).toBe(1)
    expect(ev[0]?.footer).toEqual([`a=${floorSec(r.fake.now() - T0) / 1000} EXITED`])
    const v = shown(r.editor.paints.slice(n0)).map((x) => x.v)
    expect(nonDecreasing(v)).toBe(true)
    r.sched.stop()
  })

  for (const kind of ["prefetch", "event"] as const) {
    it(`drops the result of a ${kind} call in flight at a wall step back (old grid)`, async () => {
      // Only the calls before the step are slow (600 ms).
      let slow = true
      const r = rig({ slot: { invoke: nowSlot(() => (slow ? 600 : 50)), refreshOn: ["e"] } })
      await r.fake.tick(3_000)
      if (kind === "event") {
        // An event call between two frames: no hold, it paints at its settle.
        await toPhase(r.fake, 100)
        r.bus.emit("e", {})
        await r.fake.tick(200)
      } else {
        // T-200: the prefetch for T is in flight for 600 ms.
        await toPhase(r.fake, 800)
      }
      r.fake.jumpWall(-60_000)
      slow = false
      const n0 = r.editor.paints.length
      await r.fake.tick(4_000)
      const after = shown(r.editor.paints.slice(n0))
      expect(after.length).toBeGreaterThanOrEqual(3)
      // No old-grid value (a second near +3 s) shows after the step.
      for (const x of after) expect(x.v).toBeLessThan(0)
      expect(nonDecreasing(after.map((x) => x.v))).toBe(true)
      // The grid works again: the last frames paint on time, at T+5.
      for (const x of after.slice(-2)) expect(x.wall).toBe(x.v * 1000 + OFFSET_MS)
      r.sched.stop()
    })
  }

  it("S6b storm (10 events/s) with a 600 ms handler paints at least once per second", async () => {
    const calls: number[] = []
    const r = rig({ slot: { invoke: nowSlot(() => 600, calls), refreshOn: ["e"] } })
    await r.fake.tick(3_000)
    const from = r.fake.now()
    const n0 = r.editor.paints.length
    for (let i = 0; i < 50; i++) {
      r.bus.emit("e", {})
      await r.fake.tick(100)
    }
    const during = r.editor.paints.slice(n0)
    for (let sec = 0; sec < 5; sec++) {
      const lo = from + sec * 1000
      expect(during.filter((p) => p.at >= lo && p.at < lo + 1000).length).toBeGreaterThanOrEqual(1)
    }
    const v = shown(during).map((x) => x.v)
    expect(nonDecreasing(v)).toBe(true)
    // At most one paint per call: bounded by 1 / latency.
    expect(during.length).toBeLessThanOrEqual(calls.length)
    r.sched.stop()
  })

  it("S9 (R3) a late frame timer after a call event: the tree time never goes back", async () => {
    const r = soakRig({ seed: 1, slots: 0, latency: () => 0, lateness: () => 0 })
    await r.fake.tick(3_000)
    const B = floorSec(r.fake.now() - OFFSET_MS)
    await r.fake.tick(B + 900 - r.fake.now())
    // The timer of B+1005 is now about 1 s late.
    r.fake.stall(B + 2_002 - r.fake.now())
    const n0 = r.editor.paints.length
    r.tracker.queue("c2", "Read", { file_path: "/w/x.ts" })
    await r.fake.tick(0)
    await r.fake.tick(10)
    const t = r.editor.paints.slice(n0).map(treeSeconds)
    expect(t.length).toBeGreaterThanOrEqual(1)
    expect(nonDecreasing(t)).toBe(true)
    r.stop()
  })

  it("R3 a wall step back resets the tree guard: the time steps back one time, then +1", async () => {
    const r = soakRig({ seed: 3, slots: 1, latency: () => 50, lateness: () => 0 })
    await r.fake.tick(20_000)
    const before = treeSeconds(r.editor.paints.at(-1)!)
    r.fake.jumpWall(-5_000)
    const n0 = r.editor.paints.length
    await r.fake.tick(4_000)
    const t = r.editor.paints.slice(n0).map(treeSeconds)
    expect(t.length).toBeGreaterThanOrEqual(4)
    expect(t[0]).toBeLessThan(before)
    // After the one step back: +1 per frame. The first slot result after
    // the re-base comes 50 ms after its frame, so one paint repeats the time.
    for (let i = 1; i < t.length; i++) expect([0, 1]).toContain((t[i] ?? 0) - (t[i - 1] ?? 0))
    expect((t.at(-1) ?? 0) - (t[0] ?? 0)).toBeGreaterThanOrEqual(3)
    r.stop()
  })

  it("R5 an older result never replaces a newer shown value (shownT guard)", async () => {
    const r = rig({ slot: { invoke: nowSlot(() => 30), refreshOn: ["e"] } })
    await r.fake.tick(3_000)
    // Frame T+1000 is shown. The wall steps back 600 ms (no re-base): an
    // event now renders the older second T.
    await toPhase(r.fake, 10)
    const shownV = shown(r.editor.paints).at(-1)?.v ?? 0
    r.fake.jumpWall(-600)
    r.bus.emit("e", {})
    await r.fake.tick(100)
    expect(r.sched.snapshot().get("a")).toBe(`a=${shownV}`)
    const v = shown(r.editor.paints).map((x) => x.v)
    expect(nonDecreasing(v)).toBe(true)
    r.sched.stop()
  })

  it("R6 an event paint inside the second shows the tree time of the frame T", async () => {
    const r = soakRig({ seed: 4, slots: 0, latency: () => 0, lateness: () => 0 })
    await r.fake.tick(5_000)
    await r.fake.tick(floorSec(r.fake.now()) + 1_000 + OFFSET_MS - r.fake.now())
    const frame = r.editor.paints.at(-1)!
    const frameT = treeSeconds(frame)
    // Event paints at T+50 .. T+950: for each start phase of the call, one
    // of them is one real second after the start more than the frame.
    for (let i = 0; i < 19; i++) {
      await r.fake.tick(50)
      r.tracker.queue(`q${i}`, "Read", { file_path: "/w/x.ts" })
      const p = r.editor.paints.at(-1)!
      expect(Math.floor(p.at / 1000)).toBe(Math.floor(frame.at / 1000))
      expect(treeSeconds(p)).toBe(frameT)
    }
    r.stop()
  })

  it("R7 a throw in a frame commit goes to the scheduler log one time", async () => {
    const fake = new FakeClock({ start: T0 + 100 })
    const logs: string[] = []
    let fail = false
    const sink = {
      setFooterLines: () => {
        if (fail) throw new Error("paint failed")
      },
    }
    const inv = nowSlot(() => 50)
    const slot = makeSlot({ id: "a", refreshMs: 1000, invoke: (ctx) => inv(ctx as SoakCtx, fake) })
    const sched = new LiveAreaScheduler([slot], sink, {
      setTimeout: fake.setTimeout,
      clearTimeout: fake.clearTimeout,
      now: fake.now,
      logger: (m) => logs.push(m),
    })
    sched.start()
    await fake.tick(2_000)
    fail = true
    await fake.tick(5_000)
    expect(
      logs.filter((m) => m.includes("frame clock commit threw: Error: paint failed")),
    ).toHaveLength(1)
    // The clock runs on.
    fail = false
    await fake.tick(1_000)
    expect(fake.pendingCount()).toBeGreaterThanOrEqual(1)
    sched.stop()
  })

  // A long period and a step back of less than two periods. Before the fix
  // the slot froze for up to two periods, and `accept` dropped each event
  // result (its second was below the shown frame of the old grid).
  for (const [p, step] of [
    [60_000, -100_000],
    [3_600_000, -1_800_000],
  ] as const) {
    it(`R8 period ${p / 1000} s, wall ${step / 1000} s: an event result paints in 1 s`, async () => {
      const r = rig({ slot: { invoke: nowSlot(() => 20), refreshOn: ["e"], refreshMs: p } })
      await r.fake.tick(p + 3_000)
      const lastT = r.clock.commits.at(-1) ?? 0
      r.fake.jumpWall(step)
      const n0 = r.editor.paints.length
      r.bus.emit("e", {})
      await r.fake.tick(1_000)
      const after = shown(r.editor.paints.slice(n0))
      expect(after.length).toBeGreaterThanOrEqual(1)
      // The value is the new wall second, not a value of the old grid.
      for (const x of after) expect(x.v * 1000).toBe(floorSec(x.wall))
      // A second event result also shows.
      await r.fake.tick(4_000)
      const n1 = r.editor.paints.length
      r.bus.emit("e", {})
      await r.fake.tick(1_000)
      const again = shown(r.editor.paints.slice(n1))
      expect(again.length).toBeGreaterThanOrEqual(1)
      for (const x of again) expect(x.v * 1000).toBe(floorSec(x.wall))
      // In one period the clock runs and sees the step. Then the last commit
      // is the latest boundary of the wall time (a re-base when the wall is
      // before `lastT`), and each shown value is its wall second.
      await r.fake.tick(p + 1_000)
      const latest = r.clock.commits.at(-1) ?? 0
      expect(latest).toBe(floorTo(r.fake.now() - OFFSET_MS, p))
      expect(latest).toBeLessThanOrEqual(lastT)
      const v = shown(r.editor.paints.slice(n0))
      expect(nonDecreasing(v.map((x) => x.v))).toBe(true)
      for (const x of v) expect(x.v * 1000).toBe(floorSec(x.wall))
      r.sched.stop()
    })
  }
})
