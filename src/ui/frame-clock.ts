/**
 * The frame clock of the live area: one host timer on a wall-aligned grid.
 *
 * Each frame has one logical time `T` (epoch ms, a multiple of the period of
 * the subscriber). All live text that shows a time renders with `T`, not
 * with `Date.now()`. Thus all clocks on the screen change in the same paint,
 * on the wall-clock second boundary.
 *
 * - Prefetch: a subscriber with `prefetch` gets `prefetch(T)` at
 *   `T - LEAD_MS`. A slot handler starts its IO there, with `ctx.nowMs = T`.
 * - Commit: each subscriber gets `commit(T)` at `T + OFFSET_MS`. All commits
 *   of one run go inside one `batch()`, so the editor paints one time.
 * - One timer only. Each arm computes the delay again from `now()`, so the
 *   grid does not drift, and a stall does not cause a burst: after a stall
 *   each subscriber gets one commit, with the latest boundary.
 * - Idle: no subscriber, no timer.
 * - Wall step back: the clock re-bases a subscriber when
 *   `now - OFFSET_MS + REBASE_TOLERANCE_MS < lastCommitT`, that is, when the
 *   wall clock is more than 1 s before the last committed boundary (NTP
 *   step, manual set, VM restore). The clock checks this at each run. The
 *   timer delays are monotonic, so the clock sees a step at the next armed
 *   run, at most one period after the step. (Between the step and that run,
 *   an event paint of the slot scheduler has its own guard.) The re-base
 *   forgets the old grid of the subscriber: the clock calls `rebase(T)`,
 *   then commits `T` (the latest boundary of the new wall time) in the same
 *   run. The displayed clocks step back one time, then continue. Without the
 *   re-base, no frame would run until the wall comes back to the old grid.
 *   When the condition is false at the run, the wall is at most 1 s before
 *   the last commit, so the next commit is the next boundary of the wall
 *   time, and comes at most one period plus 1 s after that run. The
 *   tolerance is the same for all periods, so a sub-second slew or step
 *   does not re-base a spinner. In monotonic time the condition is never
 *   true. A step forward needs no re-base: the next run commits the latest
 *   boundary.
 * - Errors: a throw in a subscriber or in the batch does not stop the clock.
 *   The clock gives each different error one time to `onError` in each
 *   window of `ERROR_DEDUPE_WINDOW_MS`.
 *
 * @module ui/frame-clock
 */

import {
  type DiagnosticBus,
  Facility,
  getDiagnosticBus,
  Severity,
} from "@minimal-agent/core/host/diagnostics"

/** The commit runs this long after the boundary. */
export const OFFSET_MS = 5

/** The prefetch runs this long before the boundary. */
export const LEAD_MS = 400

/** The longest period: 1 h. A longer (or infinite) period is set to it. */
export const MAX_PERIOD_MS = 3_600_000

/** The longest `setTimeout` delay. A longer delay overflows to 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The clock re-bases a subscriber when the wall clock is more than this
 * many ms before its last committed boundary. See the module doc.
 */
export const REBASE_TOLERANCE_MS = 1000

/**
 * The number of different errors that the clock reports in one dedupe
 * window. Then it stops until the window ends.
 */
const MAX_REPORTED_ERRORS = 32

/** The clock forgets the reported errors after this time (10 min). */
export const ERROR_DEDUPE_WINDOW_MS = 600_000

/** `ms` floored to the whole second. */
export function floorSec(ms: number): number {
  return Math.floor(ms / 1000) * 1000
}

/** One consumer of the frame clock. */
export interface FrameSubscriber {
  /**
   * The period in ms. Use 1000 or a multiple of 1000. A sub-second period
   * (125, 200, 250, 500) is only for animation, and must divide 1000.
   */
  periodMs: number
  /** Runs at `T - LEAD_MS`. Start the IO for the frame `T` here. */
  prefetch?: (T: number) => void
  /** Runs at `T + OFFSET_MS`, inside the batch of the run. Paint with `T`. */
  commit: (T: number) => void
  /**
   * The wall clock went back past the last committed boundary. The clock
   * forgot the old grid of this subscriber. Forget all state that has a
   * frame time of the old grid (the shown frame, held results). `T` is the
   * boundary that the clock commits in the same run, after this call.
   */
  rebase?: (T: number) => void
}

/** The part of the clock that a throw came from. */
export type FrameClockErrorSource = "commit" | "prefetch" | "rebase" | "batch"

/** Injections for tests. The defaults are the real clock and timers. */
export interface FrameClockDeps {
  now?: () => number
  setTimeout?: (cb: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  /** Wraps the commits of one run. The REPL gives `editor.batch`. */
  batch?: (fn: () => void) => void
  /**
   * Gets a throw of a subscriber or of the batch. The clock continues. Each
   * different error (source and message) comes one time only, so a
   * subscriber that throws on each frame does not fill the log.
   */
  onError?: (err: unknown, source: FrameClockErrorSource) => void
}

interface SubState {
  sub: FrameSubscriber
  /** The last boundary that got a prefetch. */
  lastPrefetchT: number
  /** The last boundary that got a commit. */
  lastCommitT: number
}

/**
 * The live-area frame clock. One per REPL. The status controller and the
 * slot scheduler subscribe to it. See the module doc.
 */
export class FrameClock {
  private readonly nowFn: () => number
  private readonly setT: (cb: () => void, ms: number) => unknown
  private readonly clearT: (handle: unknown) => void
  private batchFn: (fn: () => void) => void
  private readonly onError: ((err: unknown, source: FrameClockErrorSource) => void) | null
  /** The errors that `onError` got already (source and message). */
  private readonly reported = new Set<string>()
  /** The start of the dedupe window of `reported` (real time, epoch ms). */
  private reportedSince = Number.NaN
  private readonly subs = new Set<SubState>()
  private timer: unknown = null
  /** True while `run()` calls the subscribers. `arm()` waits for the end. */
  private running = false

  constructor(deps: FrameClockDeps = {}) {
    this.nowFn = deps.now ?? (() => Date.now())
    this.setT = deps.setTimeout ?? ((cb, ms) => setTimeout(cb, ms))
    this.clearT =
      deps.clearTimeout ?? ((h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]))
    this.batchFn = deps.batch ?? ((fn) => fn())
    this.onError = deps.onError ?? null
  }

  /** Set the batch function after construction (the editor can come later). */
  setBatch(batch: (fn: () => void) => void): void {
    this.batchFn = batch
  }

  /** The real time, epoch ms. Use it for logic, not for display text. */
  now(): number {
    return this.nowFn()
  }

  /** The frame time of an event paint: the real time floored to the second. */
  renderNow(): number {
    return floorSec(this.nowFn())
  }

  /** Run `fn` in the batch: one paint for all the live-area changes in it. */
  batch(fn: () => void): void {
    this.batchFn(fn)
  }

  /** True while a timer is armed. For tests and diagnostics. */
  isArmed(): boolean {
    return this.timer !== null
  }

  /** Add a subscriber. Returns the function that removes it. */
  subscribe(sub: FrameSubscriber): () => void {
    // The first commit is the next boundary, not the boundary that is past.
    // When the prefetch time of the next boundary is past already, that
    // prefetch does not run late: the subscriber makes its own first call.
    const now = this.nowFn()
    const p = periodOf(sub)
    const lastCommitT = floorTo(now - OFFSET_MS, p)
    const next = lastCommitT + p
    const lastPrefetchT = now >= next - LEAD_MS ? next : lastCommitT
    const state: SubState = { sub, lastPrefetchT, lastCommitT }
    this.subs.add(state)
    this.arm()
    return () => {
      if (this.subs.delete(state)) this.arm()
    }
  }

  /** Remove all subscribers and the timer. */
  stop(): void {
    this.subs.clear()
    this.clearTimer()
  }

  /** Compute the next due time from `now()` and arm the one timer. */
  private arm(): void {
    if (this.running) return
    this.clearTimer()
    if (this.subs.size === 0) return
    const now = this.nowFn()
    let at = Number.POSITIVE_INFINITY
    for (const s of this.subs) at = Math.min(at, this.dueAt(s, now))
    this.timer = this.setT(() => this.run(), timerDelay(at - now))
  }

  /** The time of the next event (prefetch or commit) of one subscriber. */
  private dueAt(s: SubState, now: number): number {
    const p = periodOf(s.sub)
    const lastDue = floorTo(now - OFFSET_MS, p)
    // A due commit, or a wall step back: `run()` re-bases at once.
    if (lastDue > s.lastCommitT || wentBack(s, now)) return now
    let at = lastDue + p + OFFSET_MS
    if (hasPrefetch(s.sub)) {
      const next = lastDue + p
      const target = next > s.lastPrefetchT ? next : next + p
      at = Math.min(at, Math.max(now, target - LEAD_MS))
    }
    return at
  }

  /**
   * Run the due events. A late timer (a stall) gives each subscriber one
   * commit only, with the latest boundary: no burst, no double tick. A wall
   * step back re-bases the subscriber first (see the module doc).
   */
  private run(): void {
    this.timer = null
    const now = this.nowFn()
    const rebases: Array<[SubState, number]> = []
    const commits: Array<[SubState, number]> = []
    const prefetches: Array<[SubState, number]> = []
    for (const s of this.subs) {
      const p = periodOf(s.sub)
      const lastDue = floorTo(now - OFFSET_MS, p)
      if (wentBack(s, now)) {
        // Forget the old grid. The boundary `lastDue` commits in this run.
        s.lastCommitT = lastDue - p
        s.lastPrefetchT = s.lastCommitT
        rebases.push([s, lastDue])
      }
      if (lastDue > s.lastCommitT) {
        s.lastCommitT = lastDue
        commits.push([s, lastDue])
      }
      const next = lastDue + p
      if (hasPrefetch(s.sub) && now >= next - LEAD_MS && next > s.lastPrefetchT) {
        s.lastPrefetchT = next
        prefetches.push([s, next])
      }
    }
    this.running = true
    try {
      for (const [s, T] of rebases) {
        if (this.subs.has(s)) this.safeCall("rebase", () => s.sub.rebase?.(T))
      }
      if (commits.length > 0) {
        // A throw in the batch (the editor repaint) must not escape the
        // timer, and must not stop the prefetches below.
        this.safeCall("batch", () =>
          this.batchFn(() => {
            for (const [s, T] of commits) {
              if (this.subs.has(s)) this.safeCall("commit", () => s.sub.commit(T))
            }
          }),
        )
      }
      for (const [s, T] of prefetches) {
        if (this.subs.has(s)) this.safeCall("prefetch", () => s.sub.prefetch?.(T))
      }
    } finally {
      this.running = false
      this.arm()
    }
  }

  /**
   * Call one subscriber (or the batch). A throw must not stop the clock or
   * the other subscribers, so it is caught here. `onError` gets each
   * different error one time.
   */
  private safeCall(source: FrameClockErrorSource, fn: () => void): void {
    try {
      fn()
    } catch (err) {
      this.report(err, source)
    }
  }

  private report(err: unknown, source: FrameClockErrorSource): void {
    if (!this.onError) return
    // A new window starts after ERROR_DEDUPE_WINDOW_MS (or after a wall step
    // back): the clock forgets the reported errors and reports them again.
    const now = this.nowFn()
    const age = now - this.reportedSince
    if (!(age >= 0 && age < ERROR_DEDUPE_WINDOW_MS)) {
      this.reported.clear()
      this.reportedSince = now
    }
    if (this.reported.size >= MAX_REPORTED_ERRORS) return
    const key = `${source}:${err instanceof Error ? err.message : String(err)}`
    if (this.reported.has(key)) return
    this.reported.add(key)
    try {
      this.onError(err, source)
    } catch {
      // best-effort: the report must not stop the clock.
    }
  }

  private clearTimer(): void {
    if (this.timer === null) return
    this.clearT(this.timer)
    this.timer = null
  }
}

/**
 * The period of a subscriber: a whole number of ms in
 * `[1, MAX_PERIOD_MS]`. `NaN` gives 1000. A larger (or infinite) period
 * gives `MAX_PERIOD_MS`, so the timer delay does not overflow.
 */
export function periodOf(sub: { periodMs: number }): number {
  const p = Math.floor(sub.periodMs)
  if (Number.isNaN(p)) return 1000
  return Math.min(MAX_PERIOD_MS, Math.max(1, p))
}

/** The `setTimeout` delay for `ms`: in `[0, MAX_TIMER_MS]`. `NaN` gives 1000. */
export function timerDelay(ms: number): number {
  if (Number.isNaN(ms)) return 1000
  return Math.min(MAX_TIMER_MS, Math.max(0, ms))
}

/**
 * True when the wall clock is more than `REBASE_TOLERANCE_MS` before the
 * last committed boundary. The check uses the real time, not the floored
 * `lastDue`, so a long period re-bases on a step back of more than 1 s past
 * the boundary. In monotonic time `now - OFFSET_MS >= lastCommitT` always.
 * A smaller step back does not re-base: the next commit is the next
 * boundary of the wall time, at most one period plus 1 s after this run.
 */
function wentBack(s: SubState, now: number): boolean {
  return now - OFFSET_MS + REBASE_TOLERANCE_MS < s.lastCommitT
}

/** Only a period of a whole second or more gets a prefetch (it is 400 ms early). */
function hasPrefetch(sub: FrameSubscriber): boolean {
  return sub.prefetch !== undefined && periodOf(sub) >= 1000
}

/** `ms` floored to a multiple of `period`. */
export function floorTo(ms: number, period: number): number {
  return Math.floor(ms / period) * period
}

/**
 * Send a throw of the frame clock to the diagnostic bus, as a warning.
 * The clock sends each different error one time only.
 */
export function reportFrameClockError(
  err: unknown,
  source: FrameClockErrorSource,
  bus: DiagnosticBus = getDiagnosticBus(),
): void {
  const msg = err instanceof Error ? err.message : String(err)
  try {
    bus.emit({
      ts: Date.now(),
      severity: Severity.Warning,
      facility: Facility.User,
      source: "live-area.frame-clock",
      message: `frame clock ${source} threw: ${msg}`,
      structuredData: { source, error: msg },
    })
  } catch {
    // best-effort: a diagnostic must not stop the clock.
  }
}

/**
 * The one frame clock of the REPL live area. The status controller and the
 * slot scheduler paint on its frames, in one batch of `editor` (when it has
 * one). It has no timer until a consumer subscribes. A throw in a frame goes
 * to the diagnostic bus.
 */
export function createFrameClock(editor: { batch?(fn: () => void): void }): FrameClock {
  return new FrameClock({
    batch: (fn) => (editor.batch ? editor.batch(fn) : fn()),
    onError: (err, source) => reportFrameClockError(err, source),
  })
}
