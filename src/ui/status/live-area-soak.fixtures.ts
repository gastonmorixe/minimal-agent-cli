/**
 * The rig of the live-area soak tests: the frame clock, the status
 * controller with one running tool call, the slot scheduler and a fake
 * editor with a real batch. All on a fake clock. Not a test file itself.
 */

import type { EventBus } from "@minimal-agent/core/host/event-bus"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import type { LiveAreaHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { LiveBatch, statusRowsEqual } from "../../editor/live-batch.ts"
import { TOOL_PRESENTATION } from "../../plugins-ui/tool-presentation.ts"
import { clearFooterTails } from "../../terminal-kit/footer-tail.ts"
import { FrameClock, type FrameSubscriber } from "../frame-clock.ts"
import type { Spinner } from "../spinner/index.ts"
import { LiveAreaStatusController } from "./live-area-controller.ts"
import { FakeClock, makeSlot } from "./live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler } from "./live-area-scheduler.ts"
import { ToolCallTracker } from "./tool-calls.ts"

/** The handler context with the frame time (optional in an older core). */
export type SoakCtx = LiveAreaHandlerContext & { nowMs?: number }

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

/** One paint of the fake editor: the time and the visible live rows. */
export interface Paint {
  at: number
  status: readonly string[]
  footer: readonly string[]
}

/** A fake editor with the real batch rules: one paint per batch. */
export class SoakEditor {
  readonly paints: Paint[] = []
  private status: readonly string[] | null = null
  private footer: readonly string[] = []
  private readonly live: LiveBatch

  constructor(private readonly now: () => number) {
    this.live = new LiveBatch(() =>
      this.paints.push({
        at: this.now(),
        status: (this.status ?? []).map(stripAnsi),
        footer: [...this.footer],
      }),
    )
  }

  batch(fn: () => void): void {
    this.live.run(fn)
  }

  setStatus(text: string | readonly string[] | null): void {
    const next = text == null ? null : typeof text === "string" ? [text] : [...text]
    if (statusRowsEqual(this.status, next)) return
    this.status = next
    this.live.request()
  }

  setFooterLines(lines: string[]): void {
    if (statusRowsEqual(this.footer, lines)) return
    this.footer = [...lines]
    this.live.request()
  }
}

/** A frame clock that logs each prefetch (time and frame). */
export class SpyFrameClock extends FrameClock {
  readonly prefetches: Array<{ at: number; T: number }> = []

  override subscribe(sub: FrameSubscriber): () => void {
    const inner = sub.prefetch
    if (!inner) return super.subscribe(sub)
    return super.subscribe({
      ...sub,
      prefetch: (T) => {
        this.prefetches.push({ at: this.now(), T })
        inner(T)
      },
    })
  }
}

const fakeSpinner: Spinner = {
  willShow: () => undefined,
  didShow: () => undefined,
  willDisappear: () => undefined,
  didDisappear: () => undefined,
  render: () => ({ glyph: "*" }),
}

/** Options of {@link soakRig}. */
export interface SoakOptions {
  seed: number
  slots: number
  /** The handler latency in ms, from the PRNG. */
  latency: (rand: () => number) => number
  /** Timer lateness in ms. Default 0-20 ms. */
  lateness?: (rand: () => number) => number
  /** Events of the bus that call each slot (`refreshOn`). */
  refreshOn?: string[]
  bus?: EventBus
  /** Start one tool call (the tree). Default true. */
  toolCall?: boolean
}

/** The soak rig: the clock, the editor, and the live counts of the handlers. */
export interface SoakRig {
  fake: FakeClock
  frame: SpyFrameClock
  editor: SoakEditor
  sched: LiveAreaScheduler
  ctrl: LiveAreaStatusController
  /** The open tool calls of the tree. A change makes an event paint. */
  tracker: ToolCallTracker
  /** The most handler calls in flight at the same time, per slot. */
  maxInFlight: number[]
  stop(): void
}

/** The rig start: a random ms phase inside one second. */
const BASE_MS = 1_700_000_000_000

/**
 * Build the rig. Slot `i` returns `s<i> <seconds>`, with the seconds
 * `floor((ctx.nowMs - start_i) / 1000)` and a random start phase. The tool
 * call (when on) starts at the rig start, at a random phase too.
 */
export function soakRig(opts: SoakOptions): SoakRig {
  // The footer tails are module state. A tail from an other test adds text
  // to the slot lines, and then `clocksOf` cannot read the seconds.
  clearFooterTails()
  const rand = seeded(opts.seed)
  const lateness = opts.lateness ?? ((r: () => number) => Math.floor(r() * 21))
  const fake = new FakeClock({
    start: BASE_MS + Math.floor(rand() * 1000),
    lateness: () => lateness(rand),
  })
  const editor = new SoakEditor(fake.now)
  const frame = new SpyFrameClock({
    now: fake.now,
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    batch: (fn) => editor.batch(fn),
  })
  const tracker = new ToolCallTracker({ now: fake.now })
  const ctrl = new LiveAreaStatusController(new StatusBus(), editor, {
    spinner: fakeSpinner,
    now: fake.now,
    frameClock: frame,
    toolTree: { tracker, presentation: TOOL_PRESENTATION, cwd: "/w", columns: () => 120 },
  })
  const maxInFlight: number[] = []
  const slots = Array.from({ length: opts.slots }, (_, i) => {
    const start = fake.now() - Math.floor(rand() * 5_000)
    let inFlight = 0
    maxInFlight[i] = 0
    const slot = makeSlot({
      id: `s${i}`,
      refreshMs: 1000,
      invoke: (ctx: SoakCtx) =>
        new Promise<string | null>((resolve) => {
          inFlight++
          maxInFlight[i] = Math.max(maxInFlight[i] ?? 0, inFlight)
          const T = ctx.nowMs ?? fake.now()
          fake.setTimeout(() => {
            inFlight--
            resolve(`s${i} ${Math.floor((T - start) / 1000)}`)
          }, opts.latency(rand))
        }),
    })
    if (opts.refreshOn) slot.definition.refreshOn = opts.refreshOn
    return slot
  })
  const sched = new LiveAreaScheduler(slots, editor, {
    setTimeout: fake.setTimeout,
    clearTimeout: fake.clearTimeout,
    now: fake.now,
    frameClock: frame,
    logger: () => {},
    ...(opts.bus ? { bus: opts.bus } : {}),
  })
  ctrl.start()
  sched.start()
  if (opts.toolCall !== false) {
    tracker.queue("c1", "Fetch", { url: "https://a.com" })
    tracker.start("c1", "Fetch", { url: "https://a.com" }, true)
  }
  return {
    fake,
    frame,
    editor,
    sched,
    ctrl,
    tracker,
    maxInFlight,
    stop: () => {
      sched.stop()
      ctrl.stop()
      frame.stop()
    },
  }
}

/** Seconds of a tool time text: `12s`, `1m04s`, `1h02m`. */
function toolSeconds(text: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text)
  if (!m) return Number.NaN
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
}

/** The clocks of one paint: the tree time, then each slot. */
export function clocksOf(paint: Paint, slots: number): number[] {
  const row = paint.status[0] ?? ""
  const tree = /· (\S+)$/.exec(row)
  const out = [tree ? toolSeconds(tree[1] ?? "") : 0]
  for (let i = 0; i < slots; i++) {
    const line = paint.footer.find((l) => l.startsWith(`s${i} `))
    out.push(line ? Number(line.slice(`s${i} `.length)) : Number.NaN)
  }
  return out
}

/** What the soak measures. */
export interface SoakStats {
  skips: number
  repeats: number
  backs: number
  /** Paints where some clocks changed and others did not. */
  splitPaints: number
  maxPaintsPerSecond: number
  paints: number
}

/**
 * Measure the paints after `fromMs`. A skip: a clock steps by more than one.
 * A back: a clock goes down. A repeat: one value shows for 2 s or more.
 */
export function measure(paints: readonly Paint[], slots: number, fromMs: number): SoakStats {
  const stats: SoakStats = {
    skips: 0,
    repeats: 0,
    backs: 0,
    splitPaints: 0,
    maxPaintsPerSecond: 0,
    paints: 0,
  }
  const used = paints.filter((p) => p.at >= fromMs)
  const perSecond = new Map<number, number>()
  let prev: number[] | null = null
  const since: number[] = []
  for (const p of used) {
    stats.paints++
    const sec = Math.floor(p.at / 1000)
    perSecond.set(sec, (perSecond.get(sec) ?? 0) + 1)
    const now = clocksOf(p, slots)
    if (prev) {
      let changed = 0
      for (const [i, v] of now.entries()) {
        const d = v - (prev[i] ?? v)
        if (d > 1) stats.skips++
        if (d < 0) stats.backs++
        if (d !== 0) {
          changed++
          if (p.at - (since[i] ?? p.at) >= 2_000) stats.repeats++
          since[i] = p.at
        }
      }
      if (changed > 0 && changed < now.length) stats.splitPaints++
    } else {
      for (const i of now.keys()) since[i] = p.at
    }
    prev = now
  }
  for (const n of perSecond.values())
    stats.maxPaintsPerSecond = Math.max(stats.maxPaintsPerSecond, n)
  return stats
}
