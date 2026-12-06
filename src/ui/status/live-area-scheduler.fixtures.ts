/**
 * Shared test fixtures for the `LiveAreaScheduler` test files
 * (`live-area-scheduler.test.ts`, `live-area-scheduler.diagnostics.test.ts`).
 * Not a test file itself.
 */

import type {
  LiveAreaHandlerContext,
  ManifestLiveAreaSlot,
  ResolvedLiveAreaSlot,
} from "@minimal-agent/core/plugin-api/types/plugin"

import { OFFSET_MS } from "../frame-clock.ts"
import type { LiveAreaSink } from "./live-area-scheduler.ts"

// ----------------------------- fake timer ---------------------------------

/** Options of {@link FakeClock}. */
export interface FakeClockOptions {
  /**
   * The start time, epoch ms. Default {@link OFFSET_MS} (5): then
   * `tick(k * 1000)` ends exactly on the commit of the frame `k * 1000`.
   */
  start?: number
  /** Extra ms added to each timer (lateness of the event loop). Default 0. */
  lateness?: () => number
}

/**
 * Fake `setTimeout`/`clearTimeout`/`now` set: a tiny min-heap of `{when, fn}`
 * entries that `tick(ms)` advances deterministically; cancellation removes
 * by id.
 */
export class FakeClock {
  /** The timer time (monotonic). */
  private t: number
  /** The wall clock minus the timer time. {@link jumpWall} changes it. */
  private wallOffset = 0
  private nextId = 1
  private q: Array<{ id: number; when: number; fn: () => void; cancelled: boolean }> = []
  private readonly lateness: () => number

  constructor(opts: FakeClockOptions = {}) {
    this.t = opts.start ?? OFFSET_MS
    this.lateness = opts.lateness ?? (() => 0)
  }

  /** The fake wall time, epoch ms. */
  now = (): number => this.t + this.wallOffset

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++
    // Drop the cancelled and fired entries, so a long soak stays fast.
    if (this.q.length > 256) this.q = this.q.filter((e) => !e.cancelled)
    this.q.push({ id, when: this.t + Math.max(0, ms) + this.lateness(), fn, cancelled: false })
    this.q.sort((a, b) => a.when - b.when)
    return { id } as unknown
  }

  clearTimeout = (handle: unknown): void => {
    const t = (handle as { id?: number })?.id
    for (const e of this.q) if (e.id === t) e.cancelled = true
  }

  /**
   * Advance virtual time by `ms` ms, firing any due (non-cancelled)
   * timers in order. After firing each timer we also let microtasks
   * settle — handlers commonly resolve a Promise, and the scheduler's
   * `.then(handle)` continuation is a microtask.
   *
   * We drain microtasks BEFORE looking for the next due timer (so a
   * just-fired handler that calls `scheduleNext` is observable on this
   * iteration), and once more at the end (so the caller can assert on
   * post-resolve state without a manual `await Promise.resolve()`
   * after every tick).
   */
  async tick(ms: number): Promise<void> {
    const target = this.t + ms
    // Drain microtasks at entry so any handlers that resolved between
    // ticks have already run before we sample the queue.
    await this.drainMicrotasks()
    while (true) {
      const next = this.q.find((e) => !e.cancelled)
      if (!next || next.when > target) break
      this.t = Math.max(this.t, next.when)
      next.cancelled = true
      next.fn()
      await this.drainMicrotasks()
    }
    this.t = target
    await this.drainMicrotasks()
  }

  /**
   * Block the fake event loop for `ms`: the time moves, but no timer runs.
   * The next {@link tick} runs the due timers late, the same as after a
   * real stall.
   */
  stall(ms: number): void {
    this.t += ms
  }

  /**
   * Step the wall clock by `ms` (negative: back), as an NTP step does. The
   * timers do not move: they run on the monotonic time.
   */
  jumpWall(ms: number): void {
    this.wallOffset += ms
  }

  /** The due times of the timers that are not cancelled (timer time). */
  pendingTimes(): number[] {
    return this.q.filter((e) => !e.cancelled).map((e) => e.when)
  }

  private async drainMicrotasks(): Promise<void> {
    // 16 turns is plenty for `Promise.resolve().then().then()` chains and
    // for an async-function body with a couple of awaits.
    for (let i = 0; i < 16; i++) await Promise.resolve()
  }

  pendingCount(): number {
    return this.q.filter((e) => !e.cancelled).length
  }
}

// -------------------------------- helpers ---------------------------------

export interface SlotSpec {
  id: string
  /** Plugin id the slot belongs to. Defaults to "fake-plugin". */
  pluginId?: string
  position?: "header" | "footer"
  order?: number
  refreshMs?: number
  timeoutMs?: number
  invoke: (ctx: LiveAreaHandlerContext) => Promise<string | null>
}

/** Hand-construct a {@link ResolvedLiveAreaSlot} fixture from a {@link SlotSpec}. */
export function makeSlot(spec: SlotSpec): ResolvedLiveAreaSlot {
  const definition: ManifestLiveAreaSlot = {
    id: spec.id,
    handler: { type: "module", path: "./fake.ts" },
    position: spec.position ?? "footer",
    ...(spec.order !== undefined ? { order: spec.order } : {}),
    refreshMs: spec.refreshMs ?? 60_000,
    timeoutMs: spec.timeoutMs ?? 5000,
  }
  return {
    definition,
    pluginId: spec.pluginId ?? "fake-plugin",
    packageDir: "/tmp/fake",
    entryAbsolute: "/tmp/fake/handler.ts",
    invoke: spec.invoke,
  }
}

/** A recording {@link LiveAreaSink} that captures every footer/decoration paint. */
export function makeSink(): LiveAreaSink & {
  footerCalls: string[][]
  decorationCalls: string[][]
} {
  const footerCalls: string[][] = []
  const decorationCalls: string[][] = []
  return {
    footerCalls,
    decorationCalls,
    setFooterLines(lines) {
      footerCalls.push([...lines])
    },
    setDecorationLines(lines) {
      decorationCalls.push([...lines])
    },
  }
}
