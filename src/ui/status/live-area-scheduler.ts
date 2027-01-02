/**
 * Periodic scheduler that drives plugin-contributed live-area slots.
 *
 * Each {@link FooterSlot} is invoked once at start (`tick=0`).
 * Then it runs on the shared frame clock (`../frame-clock.ts`), on a
 * wall-aligned grid of `periodMs = ceil(max(1000, refreshMs) / 1000) * 1000`:
 *
 * - Prefetch: at `T - 400 ms` the slot handler runs with `ctx.nowMs = T`
 *   (the frame time, a whole second). The handler renders all its time text
 *   with `ctx.nowMs`, so its clocks show exactly `T`.
 * - Commit: at `T + 5 ms` the held results of all slots go to the sink in
 *   one batch, with the tool tree and the status row. One paint per frame.
 * - A slot in flight skips the tick. The skip does not move the grid. One
 *   call runs at the settle, for the next frame when it is near.
 * - A result that comes after its commit paints on its own (rare).
 * - `refreshOn` events call the slot at once and paint at once, with
 *   `ctx.nowMs` = the real time floored to the second. In the lead window
 *   of the next frame the event result waits for that frame. An event never
 *   moves the grid.
 *
 * Per-invocation timeouts (`definition.timeoutMs`) are enforced by an
 * `AbortController` so a slow producer can't pile up multiple in-flight
 * calls.
 *
 * Results are aggregated by `position` (`"header"` → above input via
 * `setDecorationLines`, `"footer"` → below input via `setFooterLines`).
 * The aggregator only PUSHES when a slot's value changes, which paired
 * with the editor's shallow-compare in `setDecorationLines` /
 * `setFooterLines` keeps the live area free of repaint flicker at
 * steady state.
 *
 * @module ui/status/live-area-scheduler
 */

import { agentContextToEnv } from "@minimal-agent/core/host/agent-context"

import {
  type DiagnosticBus,
  Facility,
  getDiagnosticBus,
  Severity,
} from "@minimal-agent/core/host/diagnostics"
import type { EventBus } from "@minimal-agent/core/host/event-bus"
import type { PluginHost } from "@minimal-agent/core/plugin-api/types/host-capabilities"
import type {
  AgentContext,
  LiveAreaHandlerContext,
  PluginLogger,
} from "@minimal-agent/core/plugin-api/types/plugin"
import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import type { FooterSlot } from "../../plugins-ui/resolve-slot.ts"
import { getDecorationSuffix, setDecorationSuffix } from "../../terminal-kit/decoration-suffix.ts"
import { getFooterTails, setFooterTail } from "../../terminal-kit/footer-tail.ts"
import {
  FrameClock,
  floorSec,
  floorTo,
  LEAD_MS,
  MAX_PERIOD_MS,
  OFFSET_MS,
  reportFrameClockError,
} from "../frame-clock.ts"
import { SCROLLBACK_SGR_RESET, sanitizeScrollbackText } from "../sanitize-scrollback.ts"
import { readViewport, type Viewport } from "../viewport.ts"
import {
  appendFooterSuffix,
  type FooterLayout,
  type FooterPart,
  fitFooter,
  parseFooterParts,
} from "./footer-layout.ts"

type SlotValue = string | readonly FooterPart[] | null

function footerCells(columns: number): number {
  return Math.max(1, columns - 1)
}

/**
 * The handler context with the frame time. `nowMs` is optional in the core
 * contract, and an older core has no such field. The intersection type
 * checks with both.
 */
type SlotHandlerContext = LiveAreaHandlerContext & { nowMs?: number }

/**
 * The grid period of a slot: a whole number of seconds, at least one, at
 * most {@link MAX_PERIOD_MS}. `undefined` and `NaN` give 60 s. A larger (or
 * infinite) `refreshMs` gives the maximum, so the timer does not overflow.
 */
export function slotPeriodMs(refreshMs: number | undefined): number {
  const ms = refreshMs === undefined || Number.isNaN(refreshMs) ? 60_000 : refreshMs
  return Math.min(MAX_PERIOD_MS, Math.ceil(Math.max(1000, ms) / 1000) * 1000)
}

/**
 * Local port of `createPluginLogger` (`@minimal-agent/core`'s
 * `src/bus/diagnostic-bus.ts`), reimplemented here because that function
 * (and its `DiagnosticEmitter`/`StructuredData` helper types) is
 * deliberately NOT part of the public `@minimal-agent/core/host/diagnostics`
 * surface — see that barrel's own doc comment: "once a `Session` exists it
 * already carries diagnostics on its own event log... a TUI host should
 * subscribe to that instead of this process-global bus." Only the
 * boot-time half (`getDiagnosticBus`/`createDiagnosticBus`/`Severity`/
 * `Facility`) is exported, and this scheduler genuinely needs a
 * plugin-scoped logger built on top of that boot-time bus. Built only from
 * already-public pieces (`Severity`, `Facility`, the bus's own `emit`), so
 * this stays behavior-identical to core's internal copy (same severity to
 * facility/source-prefix mapping, same swallow-errors contract) without
 * reaching into a non-exported path. Takes the full `DiagnosticBus` (not
 * core's narrower, unexported `DiagnosticEmitter` type, a `Pick` of just
 * its `emit` method) since every call site here already has one of those,
 * and a `DiagnosticBus` structurally satisfies the narrower shape.
 * `PluginLogger`'s shape comes from the already-public
 * `plugin-api/types/plugin` re-export (a type-only structural mirror of the
 * same interface, confirmed by that package's own `logger.ts` doc comment).
 */
function createPluginLogger(pluginId: string, bus?: DiagnosticBus): PluginLogger {
  const targetBus = bus ?? getDiagnosticBus()
  const prefix = pluginId && pluginId.length > 0 ? `${pluginId}.` : ""
  function emit(
    severity: Severity,
  ): (source: string, message: string, sd?: Record<string, string | number | boolean>) => void {
    return (source, message, sd) => {
      try {
        targetBus.emit({
          ts: Date.now(),
          severity,
          facility: Facility.User,
          source: prefix + source,
          message,
          structuredData: sd,
        })
      } catch {
        // Plugin loggers must never throw into plugin code.
      }
    }
  }
  return {
    emergency: emit(Severity.Emergency),
    alert: emit(Severity.Alert),
    critical: emit(Severity.Critical),
    error: emit(Severity.Error),
    warn: emit(Severity.Warning),
    notice: emit(Severity.Notice),
    info: emit(Severity.Info),
    debug: emit(Severity.Debug),
  }
}

/** Sink the scheduler writes into. Mirrors the `ReplEditor` shape. */
export interface LiveAreaSink {
  setDecorationLines?(lines: string[]): void
  setFooterLines?(lines: string[]): void
}

/** Optional dependencies for testability. */
export interface LiveAreaSchedulerDeps {
  /**
   * Diagnostic stream. Retained for backwards compatibility but
   * unused by the scheduler's own diagnostics (those go through
   * {@link LiveAreaSchedulerDeps.diagnosticBus}). Some legacy tests
   * still set it.
   *
   * @deprecated The scheduler no longer writes here. Slot handlers
   * receive their own `ctx.stderr` independently.
   */
  stderr?: NodeJS.WriteStream
  /**
   * `setTimeout` injection for fake-timer tests. The scheduler
   * round-trips the returned handle through {@link clearTimeout}; it
   * never inspects the handle's runtime shape, so a fake clock is free
   * to return any sentinel (object, number, …).
   */
  setTimeout?: (cb: () => void, ms: number) => unknown
  /** `clearTimeout` injection paired with {@link setTimeout}. */
  clearTimeout?: (handle: unknown) => void
  /** The wall clock, epoch ms. Default `Date.now`. Fake-timer tests set it. */
  now?: () => number
  /**
   * The shared frame clock of the live area. The REPL gives the clock of
   * the status controller, so the slots and the tool tree paint in one
   * frame. Default: an own clock on {@link setTimeout} and {@link now}.
   */
  frameClock?: FrameClock
  /**
   * Diagnostic bus for scheduler-emitted timeout / failure events.
   * Defaults to the process-wide singleton ({@link getDiagnosticBus}).
   * Tests can inject an isolated bus to assert on emitted events.
   */
  diagnosticBus?: DiagnosticBus
  /**
   * Backwards-compat logger override. When set, replaces the
   * structured `diagnosticBus.emit(...)` calls with a single-line
   * string write — the historical behaviour. Pre-bus tests use this
   * to assert against substring matches without touching the bus.
   * Production code leaves it undefined.
   *
   * @deprecated Prefer subscribing to {@link diagnosticBus}.
   */
  logger?: (msg: string) => void
  /**
   * Plugin event bus. When provided, every slot whose definition
   * declares `refreshOn: [...]` gets a listener installed for each
   * named event; on emit, the scheduler off-cycle re-fires that slot
   * (subject to the in-flight skip — bursts don't pile up).
   *
   * Pass `undefined` (default) to disable event-driven refresh
   * entirely; slots fall back to timer-only behavior. Tests usually
   * inject a fresh `EventBus` so they can `.emit()` directly.
   */
  bus?: EventBus
  /**
   * Main-agent identity (session id, pid, model, version). Same value
   * as {@link PluginLoaderOptions.agent}; the agent constructs it once
   * at boot and passes the SAME frozen object to both the loader and
   * this scheduler so plugins see a consistent identity regardless of
   * dispatch path.
   *
   * When set, slot handler contexts gain `ctx.agent` and slot
   * subprocesses inherit the `MINIMAL_AGENT_*` env vars produced by
   * {@link agentContextToEnv}. Omit in legacy tests; back-compat
   * preserves the historical "env is just process.env" behaviour.
   */
  agent?: AgentContext
  /**
   * Resolver for a slot plugin's frozen capability host, keyed by plugin id
   * (the loader's `hostFor`). When provided, each slot's `ctx.host` is the
   * host built from THAT plugin's declared `capabilities` (deny-by-default:
   * `undefined` when the plugin declared none). Lets a live-area slot read
   * host data (e.g. `quota-status` via `ctx.host.sessionInfo`) without
   * importing `src/`. Omitted in tests that don't exercise the capability.
   */
  hostFor?: (pluginId: string) => PluginHost | undefined
  /** Enable a host-owned bottom row, even without plugin data. */
  footerLayout?: FooterLayout
  /** Read the current output dimensions on each paint. Defaults to the CLI viewport. */
  readViewport?: () => Viewport
}

interface SlotState {
  slot: FooterSlot
  parts: boolean
  tick: number
  current: SlotValue
  inFlight: boolean
  abort: AbortController | null
  /** The grid period on the frame clock. See {@link slotPeriodMs}. */
  periodMs: number
  /** The last frame that the clock committed for this slot. */
  lastCommitT: number
  /** The frame time of the shown value. An older result is not shown. */
  shownT: number
  /** A result for the frame `T`, held until the commit of `T`. */
  pending: { T: number; value: SlotValue } | null
  /** A call came while the slot was in flight. One call runs at the settle. */
  dirty: boolean
  /** The frame whose prefetch an event call made the slot skip. */
  missedT: number | null
  /** The frame time of the call in flight. */
  inFlightT: number
  /** True when the call in flight is an event call, not a prefetch. */
  inFlightEvent: boolean
  /**
   * Counts the re-bases of the frame clock (a wall step back). A call of an
   * older epoch renders on the old grid: its result is not shown.
   */
  epoch: number
  /** Removes the frame clock subscription. */
  unsubscribe: (() => void) | null
  /**
   * `true` when the previous tick emitted a timeout or failure diag
   * event. The next successful tick emits a recovery notice (via
   * `emitRecovery`) so the {@link TuiDiagnosticSurface} can clear its
   * matching slot. Resets on success.
   */
  hadFailure: boolean
}

/**
 * Drives a fixed set of live-area slots until {@link stop} is called.
 *
 * One scheduler per REPL session. Construct after the editor has
 * `start()`ed (the sink methods don't require the editor be running,
 * but the visual effect depends on it).
 */
export class LiveAreaScheduler {
  private readonly slots: SlotState[]
  private readonly sink: LiveAreaSink
  private readonly setT: (cb: () => void, ms: number) => unknown
  private readonly clearT: (h: unknown) => void
  private readonly clock: FrameClock
  /** True when the clock is our own, so `stop()` stops it. */
  private readonly ownClock: boolean
  private readonly diagnosticBus: DiagnosticBus
  private readonly legacyLogger: ((msg: string) => void) | null
  private readonly bus: EventBus | null
  private readonly agent: AgentContext | undefined
  private readonly hostFor: ((pluginId: string) => PluginHost | undefined) | undefined
  /** Listener disposers (one per `(slot, event)` pair). Walked at `stop()`. */
  private readonly busDisposers: Array<() => void> = []
  private stopped = false

  private readonly footerLayout?: FooterLayout
  private readonly readViewport: () => Viewport

  constructor(slots: FooterSlot[], sink: LiveAreaSink, deps: LiveAreaSchedulerDeps = {}) {
    this.footerLayout = deps.footerLayout
    this.readViewport = deps.readViewport ?? readViewport
    // Sort by paint order, then plugin load order.
    const ordered = slots
      .map((slot, i) => ({ slot, i, parts: Boolean(deps.footerLayout && slot.invokeFooterParts) }))
      .sort((a, b) => (a.slot.definition.order ?? 0) - (b.slot.definition.order ?? 0) || a.i - b.i)
    this.slots = ordered.map(({ slot, parts }) => ({
      slot,
      parts,
      tick: 0,
      // The host paints the bottom row immediately. Only legacy slots
      // need a placeholder to reserve their row before the first result.
      current: parts ? null : (slot.definition.placeholder ?? null),
      inFlight: false,
      abort: null,
      hadFailure: false,
      periodMs: slotPeriodMs(slot.definition.refreshMs),
      lastCommitT: Number.NEGATIVE_INFINITY,
      shownT: Number.NEGATIVE_INFINITY,
      pending: null,
      dirty: false,
      missedT: null,
      inFlightT: Number.NEGATIVE_INFINITY,
      inFlightEvent: false,
      epoch: 0,
      unsubscribe: null,
    }))
    this.sink = sink
    this.bus = deps.bus ?? null
    this.setT = deps.setTimeout ?? ((cb, ms) => setTimeout(cb, ms))
    // The default branch narrows `h` back to a real Timeout via the
    // host-typed clearTimeout. Tests inject their own pair so the
    // shape is internally consistent (cast safely confined here).
    this.clearT =
      deps.clearTimeout ?? ((h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]))
    this.ownClock = deps.frameClock === undefined
    this.clock =
      deps.frameClock ??
      new FrameClock({
        setTimeout: this.setT,
        clearTimeout: this.clearT,
        ...(deps.now ? { now: deps.now } : {}),
        onError: (err, source) =>
          this.legacyLogger
            ? this.legacyLogger(`frame clock ${source} threw: ${String(err)}`)
            : reportFrameClockError(err, source, this.diagnosticBus),
      })
    this.diagnosticBus = deps.diagnosticBus ?? getDiagnosticBus()
    this.legacyLogger = deps.logger ?? null
    this.agent = deps.agent
    this.hostFor = deps.hostFor
  }

  // ---------- diagnostic emit helpers ------------------------------------
  //
  // When `legacyLogger` is set (test injection) we emit a single-line
  // string in the historical shape. Otherwise we publish a structured
  // {@link LogEvent} on the diagnostic bus. The string shape preserves
  // the substrings legacy tests assert on (`"timed out"`,
  // `"<pluginId>/<slotId>"`, `"failed:"`). Production wiring leaves
  // `legacyLogger` null so the bus handles fan-out to file + TUI surface.
  private emitTimeout(slotLabel: string, timeoutMs: number): void {
    if (this.legacyLogger) {
      this.legacyLogger(
        "slot " +
          JSON.stringify(slotLabel) +
          " timed out after " +
          timeoutMs +
          "ms (invoke did not resolve in time); releasing inFlight gate so subsequent ticks can run",
      )
      return
    }
    this.diagnosticBus.emit({
      ts: Date.now(),
      severity: Severity.Warning,
      facility: Facility.User,
      source: "live-area.timeout",
      message:
        'slot "' +
        slotLabel +
        '" timed out after ' +
        timeoutMs +
        "ms (invoke did not resolve in time)",
      structuredData: { slot: slotLabel, "timeout-ms": timeoutMs },
    })
  }

  private emitFailure(slotLabel: string, err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err)
    if (this.legacyLogger) {
      this.legacyLogger("slot " + JSON.stringify(slotLabel) + " failed: " + msg)
      return
    }
    this.diagnosticBus.emit({
      ts: Date.now(),
      severity: Severity.Error,
      facility: Facility.User,
      source: "live-area.handler-failed",
      message: 'slot "' + slotLabel + '" handler failed: ' + msg,
      structuredData: { slot: slotLabel, error: msg },
    })
  }

  private emitRecovery(slotLabel: string): void {
    // No legacy-logger equivalent — recoveries were never logged in the
    // old code. The TuiDiagnosticSurface uses this to clear the matching
    // warn/error slot when a previously-failing producer becomes
    // healthy again.
    if (this.legacyLogger) return
    this.diagnosticBus.emit({
      ts: Date.now(),
      severity: Severity.Notice,
      facility: Facility.User,
      // Source matches the failure sources so the TUI surface clears
      // both the timeout (warn) and handler-failed (error) slots in
      // one shot. The recovery flag tells the surface to clear, not
      // populate.
      source: "live-area.timeout",
      message: 'slot "' + slotLabel + '" producing values again',
      structuredData: { slot: slotLabel, recovery: "true" },
    })
    this.diagnosticBus.emit({
      ts: Date.now(),
      severity: Severity.Notice,
      facility: Facility.User,
      source: "live-area.handler-failed",
      message: 'slot "' + slotLabel + '" producing values again',
      structuredData: { slot: slotLabel, recovery: "true" },
    })
  }

  /**
   * Kick off the first invocation of every slot.
   *
   * Order matters: we paint the placeholder rows BEFORE any
   * `fire()` runs, so the editor's first repaint already has the
   * footer at its final height — no growth-and-jump when the first
   * tick resolves a moment later. Then we wire the optional
   * `refreshOn` event listeners and finally trigger the first
   * invocation per slot.
   */
  start(): void {
    this.repaint()
    this.subscribeRefreshOn()
    for (const s of this.slots) {
      s.unsubscribe = this.clock.subscribe({
        periodMs: s.periodMs,
        prefetch: (T) => this.onPrefetch(s, T),
        commit: (T) => this.onCommit(s, T),
        rebase: () => this.onRebase(s),
      })
      // The first call. In the lead window it is the call of the next frame.
      this.fireNow(s)
    }
  }

  /**
   * Install a bus listener for every `(slot, event)` pair. Each
   * listener calls the slot at once. While a call is in flight, a burst
   * of events collapses to one call at the settle. Stored disposers
   * are walked at `stop()` to avoid leaking listeners across REPL
   * teardown.
   */
  private subscribeRefreshOn(): void {
    if (!this.bus) return
    if (this.footerLayout) {
      this.busDisposers.push(this.bus.on("terminal.resize", () => this.notifyResize()))
    }
    for (const s of this.slots) {
      const events = s.slot.definition.refreshOn ?? []
      for (const evt of events) {
        if (s.parts && evt === "terminal.resize") continue
        const dispose = this.bus.on(evt, () => {
          if (this.stopped) return
          if (s.inFlight) {
            s.dirty = true
            return
          }
          this.fireNow(s)
        })
        this.busDisposers.push(dispose)
      }
    }
  }

  /** Cancel pending timers + abort in-flight invocations. Idempotent. */
  stop(): void {
    if (this.stopped) return
    this.stopped = true
    for (const dispose of this.busDisposers) {
      try {
        dispose()
      } catch {
        // best-effort
      }
    }
    this.busDisposers.length = 0
    for (const s of this.slots) {
      s.unsubscribe?.()
      s.unsubscribe = null
      s.pending = null
      if (s.abort) {
        try {
          s.abort.abort()
        } catch {
          // best-effort
        }
        s.abort = null
      }
    }
    if (this.ownClock) this.clock.stop()
  }

  /** Refit the committed parts without calling their providers. */
  notifyResize(): void {
    if (this.footerLayout && !this.stopped) this.repaint()
  }

  /** Text rows only. Structured slots do not own a text row. */
  snapshot(): Map<string, string | null> {
    const m = new Map<string, string | null>()
    for (const s of this.slots) {
      m.set(s.slot.definition.id, typeof s.current === "string" ? s.current : null)
    }
    return m
  }

  /** The frame clock calls this at `T - LEAD_MS`: start the call for `T`. */
  private onPrefetch(s: SlotState, T: number): void {
    if (this.stopped) return
    if (s.inFlight) {
      // Skip this frame. The grid does not move. When an event call for an
      // older frame holds the slot, its settle runs one call for this frame
      // (see `takeRefire`). An overrun of a periodic call only skips.
      if (s.inFlightEvent && s.inFlightT < T) s.missedT = T
      return
    }
    this.fire(s, T, true, false)
  }

  /** The frame clock calls this at `T + OFFSET_MS`, inside the frame batch. */
  private onCommit(s: SlotState, T: number): void {
    if (T > s.lastCommitT) s.lastCommitT = T
    const held = s.pending
    if (!held || held.T > T) return
    s.pending = null
    if (held.T < T - s.periodMs) {
      // A forward wall step or a long stall: the held result is more than
      // one period old, so its time text is wrong. Do not show it. Get a new
      // value now (or at the settle of the call in flight).
      if (s.inFlight) s.dirty = true
      else this.fireNow(s)
      return
    }
    if (held.T >= s.shownT) {
      s.current = held.value
      s.shownT = held.T
    }
    this.repaint()
  }

  /**
   * The wall clock went back (see `FrameSubscriber.rebase`). Forget all
   * frame times of the old grid, so a result of the new grid shows. The
   * result of a call in flight is on the old grid: drop it, and run one new
   * call at its settle. Else run a new call now.
   */
  private onRebase(s: SlotState): void {
    s.epoch++
    s.shownT = Number.NEGATIVE_INFINITY
    s.lastCommitT = Number.NEGATIVE_INFINITY
    s.pending = null
    s.missedT = null
    if (s.inFlight) s.dirty = true
    else this.fireNow(s)
  }

  /**
   * An event call (start, `refreshOn`, settle re-fire). In the lead window
   * of the next frame the call is for that frame, and its result waits for
   * the commit. Else the call renders at the real time floored to the
   * second, and its result paints at once. The grid does not move.
   */
  private fireNow(s: SlotState, event = true): void {
    const now = this.clock.now()
    if (floorSec(now) + 1000 < s.shownT) {
      // The wall clock is more than 1 s before the shown frame, but the
      // clock did not re-base (an event paint can be up to one period past
      // the last commit). Without a reset, `accept` drops the new result.
      // Do the same reset as a re-base. `onRebase` calls this method again,
      // and then `shownT` is -Infinity.
      this.onRebase(s)
      return
    }
    const nextT = floorTo(now - OFFSET_MS, s.periodMs) + s.periodMs
    if (now >= nextT - LEAD_MS && now < nextT) this.fire(s, nextT, true, event)
    else this.fire(s, floorSec(now), false, event)
  }

  /**
   * At the settle: the kind of the one more call that must run. `dirty`:
   * events came while the call was in flight. `missed`: an event call made
   * the slot skip the prefetch of the next frame, and that frame has not
   * started yet. A `missed` call counts as periodic, so its own overrun only
   * skips (no chain of calls).
   */
  private takeRefire(s: SlotState): "dirty" | "missed" | null {
    const missed = s.missedT
    s.missedT = null
    const dirty = s.dirty
    s.dirty = false
    if (dirty) return "dirty"
    const have = Math.max(s.shownT, s.pending?.T ?? Number.NEGATIVE_INFINITY)
    const due = missed !== null && missed > have
    return due && this.clock.now() < missed ? "missed" : null
  }

  /**
   * The result of a call for the frame `T`. A held result waits for the
   * commit of `T`. A result that is older than the shown value is not shown.
   * `paint: false` when a new call follows at once: its result paints.
   */
  private accept(s: SlotState, T: number, hold: boolean, value: SlotValue, paint: boolean) {
    if (T >= s.shownT) {
      if (hold && T > s.lastCommitT) {
        if (!s.pending || s.pending.T <= T) s.pending = { T, value }
        return
      }
      // Newer data for the same frame replaces a held older result.
      if (s.pending && s.pending.T <= T) s.pending = null
      s.current = value
      s.shownT = T
    }
    // Tail-only slots (tps) return null every tick and publish via
    // `setFooterTail`, so repaint also when the value did not change.
    // flushFooter dedups identical arrays.
    if (paint) this.clock.batch(() => this.repaint())
  }

  /**
   * Call the slot handler for the frame `nowMs`. `hold`: the result waits
   * for the commit of that frame. `event`: not a periodic prefetch. One
   * call per slot at a time.
   */
  private fire(s: SlotState, nowMs: number, hold: boolean, event: boolean): void {
    if (this.stopped || s.inFlight) return
    s.inFlight = true
    s.inFlightT = nowMs
    s.inFlightEvent = event
    const ac = new AbortController()
    s.abort = ac
    const timeoutMs = s.slot.definition.timeoutMs ?? 5000
    const tick = s.tick++
    const epoch = s.epoch
    const heartbeatSession =
      s.slot.pluginId === "schedule" && s.slot.definition.id === "cron_heartbeat"
        ? this.agent?.sessionId
        : undefined
    const ctx: SlotHandlerContext = {
      packageDir: s.slot.packageDir,
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...(this.agent ? agentContextToEnv(this.agent) : {}),
      } as Record<string, string>,
      abort: ac.signal,
      stderr: process.stderr,
      // Plugin-scoped logger auto-prefixes source with this slot's
      // plugin id. Slot handlers that emit `ctx.log.warn("api-fail", ...)`
      // get the emitted source `<pluginId>.api-fail` on the diag bus.
      log: createPluginLogger(s.slot.pluginId, this.diagnosticBus),
      tick,
      // Side-channel for periodic slots to fan out onto the shared bus
      // (e.g. `schedule` emits `prompt.inject` for due tasks). No-op when
      // the scheduler was built without a bus (back-compat tests).
      emit: (channel: string, payload?: unknown) => {
        if (!this.bus || channel === "schedule.cancel") return
        if (channel === "prompt.inject") {
          if (!payload || typeof payload !== "object") return
          if ("schedule" in payload) {
            if (!heartbeatSession) return
            this.bus.emit(channel, { ...payload, sessionId: heartbeatSession })
            return
          }
          // Copy only ordinary prompt data. Never invoke slot accessors.
          if (Array.isArray(payload)) return
          const proto = Object.getPrototypeOf(payload)
          if (proto !== null && proto !== Object.prototype) return
          const fields = Object.getOwnPropertyDescriptors(payload) as Record<
            string,
            PropertyDescriptor
          >
          if (Object.values(fields).some((field) => !Object.hasOwn(field, "value"))) return
          const text: unknown = fields.text?.value
          const source: unknown = fields.source?.value
          const sessionId: unknown = fields.sessionId?.value
          const ownTurn: unknown = fields.ownTurn?.value
          const key: unknown = fields.coalesceKey?.value
          if (typeof text !== "string") return
          if (source !== undefined && typeof source !== "string") return
          if (sessionId !== undefined && typeof sessionId !== "string") return
          if (ownTurn !== undefined && typeof ownTurn !== "boolean") return
          this.bus.emit(channel, {
            text,
            ...(source !== undefined && { source }),
            ...(sessionId !== undefined && { sessionId }),
            ...(ownTurn !== undefined && { ownTurn }),
            ...(source?.trim() && typeof key === "string" && key.length <= 128 && key.trim()
              ? { coalesceKey: key }
              : {}),
          })
          return
        }
        this.bus.emit(channel, payload)
      },
      agent: this.agent,
      // Capability host for THIS slot's plugin (deny-by-default: undefined
      // when the plugin declared no `capabilities`). Lets a slot read host
      // data via `ctx.host.*` without importing `src/`. See `hostFor` in
      // the loader (memoized per plugin id).
      host: this.hostFor?.(s.slot.pluginId),
      // Decoration-suffix seam: the host owns the singleton (read back in
      // `flushFooter` via `getDecorationSuffix`); the slot handler publishes
      // its badge through this function instead of importing the shared
      // module directly. Keeps the state host-side so a moved (external)
      // plugin never gets a divergent second copy of the holder.
      setDecorationSuffix: (suffix: string) => setDecorationSuffix(suffix),
      // Keyed footer-tail publisher: bound to THIS slot's plugin id so
      // concurrent plugins publish independent right-aligned segments
      // without clobbering each other. Two slots of the same plugin share
      // the key (last writer wins). See internal/terminal-render/footer-tail.
      setFooterTail: (text: string) => setFooterTail(s.slot.pluginId, text),
      // Reserve the wrap cell and only additions on this slot's rows.
      footerReservedWidth: this.reservedWidth(s, nowMs),
      // The frame time, epoch ms (a whole second). The handler renders all
      // its time text with it, not with `Date.now()`, so all clocks of the
      // live area show the same second. For a prefetch it is up to 400 ms
      // in the future: use `Date.now()` for logic.
      nowMs,
    }

    // Single-fire latch shared between the timeout path and the
    // invoke-resolved path. Whichever path runs first wins. The
    // other becomes a silent no-op.
    //
    // Why this matters: a well-behaved invoke honors `ctx.abort`,
    // so the timeout's `ac.abort()` causes invoke to reject quickly
    // and `handle()` runs via the rejection branch — `inFlight` is
    // released through the normal path.
    //
    // But not every handler is well-behaved (or every transport
    // wired through to the signal). If invoke ignores the signal
    // entirely, the original code left `s.inFlight = true` forever:
    // both heartbeat ticks and `refreshOn` bus events would skip
    // on the `if (s.inFlight) return` guard. A single stuck
    // request — e.g. a probe to a TCP socket that died during
    // macOS sleep — would deadlock every refresh path until
    // restart.
    //
    // Defensive belt: after the timeout fires we wait one
    // microtask hop for a "natural" resolution to land (the abort
    // listener may have just resolved/rejected the invoke
    // promise), then if we still have not settled we force-clean
    // ourselves so the next tick / event can run.
    const slotLabel = s.slot.pluginId + "/" + s.slot.definition.id
    let settled = false
    const handle = (next: SlotValue): void => {
      if (settled) return
      settled = true
      this.clearT(timeoutHandle)
      s.inFlight = false
      s.abort = null
      if (this.stopped) return
      // Recovery: a successful tick (non-null result) after a streak
      // of failures clears the matching warn/error slot on the TUI
      // surface. We don't emit on null because null can mean "still
      // unhealthy, just falling back to placeholder" depending on
      // the slot semantics.
      if (next !== null && s.hadFailure) {
        s.hadFailure = false
        this.emitRecovery(slotLabel)
      }
      // null from the handler means "no fresh data this tick". We
      // hold on the placeholder rather than clearing the row — a
      // clear would shrink the live-area height by one row and
      // re-introduce the prompt-jump that the placeholder exists to
      // prevent. When no placeholder is configured this collapses to
      // the previous behavior (s.current = null → row disappears).
      const resolved = s.parts ? next : (next ?? s.slot.definition.placeholder ?? null)
      // With one more call, the result paints only when its frame is newer
      // than the shown frame. Thus a storm of events (each settle is dirty)
      // still paints each new second, and an equal frame waits for the next
      // call: one paint for the event, not two.
      const refire = this.takeRefire(s)
      if (epoch === s.epoch) {
        this.accept(s, nowMs, hold, resolved, refire === null || nowMs > s.shownT)
      }
      if (refire) this.fireNow(s, refire === "dirty")
    }

    const timeoutHandle = this.setT(() => {
      try {
        ac.abort()
      } catch {
        // best-effort
      }
      // Defer for a few microtask hops so an invoke that DOES honor
      // the signal gets to win the latch (its `(out) => handle(out)`
      // continuation runs ahead of this checker). If we still have
      // not settled by then, conclude invoke is hung and free the
      // gate ourselves.
      //
      // Why TWO hops, not one: when the .then chain is built as
      //   `Promise.resolve().then(() => invoke(ctx)).then(handle)`
      // the invoke callback returns a thenable, so the runtime
      // schedules an extra "adopt" microtask to link the inner
      // promise into the chain. Counting from `resolve(...)` inside
      // the abort listener: hop 1 propagates fulfillment from the
      // inner promise to the chained one. Hop 2 is when `handle()`
      // actually runs. A single-hop checker fires BETWEEN those two
      // and would force-clean with `null`, clobbering the
      // well-behaved handler's real value. Two hops is enough across
      // V8/JSC/SpiderMonkey microtask draining. The existing
      // "aborts a slow invocation" + "well-behaved handler still
      // wins the latch" tests pin the contract.
      // `void` marks the chain as intentionally fire-and-forget. The
      // body cannot throw (it only calls `this.logger` and `handle`,
      // both of which are designed to swallow errors).
      void Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => {
          if (settled) return
          this.emitTimeout(slotLabel, timeoutMs)
          s.hadFailure = true
          handle(null)
        })
    }, timeoutMs)

    Promise.resolve()
      .then<SlotValue>(() =>
        s.parts ? s.slot.invokeFooterParts!(ctx).then(parseFooterParts) : s.slot.invoke(ctx),
      )
      .then(
        (out) => handle(out),
        (err) => {
          // Don't double-log when the latch already fired via
          // timeout (the timeout path already wrote a "timed out"
          // diagnostic and an extra "AbortError" line is just
          // noise).
          if (!settled) {
            this.emitFailure(slotLabel, err)
            s.hadFailure = true
          }
          handle(null)
        },
      )
  }

  /** Use the last known composition, including held results due in this frame. */
  private reservedWidth(slot: SlotState, frame: number): number {
    if (slot.parts || slot.slot.definition.position === "header") return 1
    const suffix = getDecorationSuffix()
    const tails = this.footerLayout ? "" : getFooterTails()
    if (!suffix && !tails) return 1

    let first: SlotState | undefined
    let pinned: SlotState | undefined
    let last: SlotState | undefined
    let multiline = false
    let candidates = 0
    for (const s of this.slots) {
      if (s.parts || s.slot.definition.position === "header") continue
      candidates++
      const line = s.pending && s.pending.T <= frame ? s.pending.value : s.current
      if (typeof line !== "string" || !line) continue
      first ??= s
      if ((s.slot.definition.order ?? 0) > 0) pinned ??= s
      last = s
      if (s === slot) multiline = line.includes("\n")
    }
    // On a cold start only a sole footer is an unambiguous carrier.
    if (!first && candidates === 1 && slot.tick === 1) {
      first = last = slot
      if ((slot.slot.definition.order ?? 0) > 0) pinned = slot
    }
    const badge = pinned ?? (this.footerLayout ? undefined : first)
    const a = slot === badge ? displayWidth(suffix) : 0
    const b = slot === last && tails ? 2 + displayWidth(tails) : 0
    // The context provides a single width. Distinct rows do not pay twice.
    return 1 + (multiline ? Math.max(a, b) : a + b)
  }

  /** Last value pushed to {@link sink.setDecorationLines}; used for dedup. */
  private lastHeader: string[] = []
  /** Last value pushed to {@link sink.setFooterLines}; used for dedup. */
  private lastFooter: string[] = []

  private repaint(): void {
    const header: string[] = []
    const footer: string[] = []
    const parts: FooterPart[] = []
    let suffixRow = -1
    for (const s of this.slots) {
      const line = s.current
      if (!line) continue
      if (typeof line !== "string") {
        parts.push(...line)
        continue
      }
      // Close styles and remove cursor commands before splitting a widget.
      const text = this.footerLayout ? sanitizeScrollbackText(line) : line
      if (!text) continue
      const isHeader = s.slot.definition.position === "header"
      const target = isHeader ? header : footer
      if (!isHeader && suffixRow < 0 && (s.slot.definition.order ?? 0) > 0) {
        suffixRow = footer.length
      }
      for (const row of text.split("\n")) target.push(row)
    }

    this.flushHeader(header)
    if (this.footerLayout) {
      const cells = footerCells(this.readViewport().columns ?? 80)
      const row = fitFooter(this.footerLayout, parts, cells, getFooterTails())
      const suffix = getDecorationSuffix()
      if (suffixRow >= 0) {
        footer[suffixRow] = appendFooterSuffix(footer[suffixRow]!, suffix, cells)
      }
      if (row) {
        // A preceding widget may lose its closing reset during clipping.
        const text = suffixRow < 0 ? appendFooterSuffix(row, suffix, cells) : row
        footer.push(SCROLLBACK_SGR_RESET + text)
      }
      this.pushFooter(footer)
    } else {
      this.flushFooter(footer, Math.max(0, suffixRow))
    }
  }

  private flushHeader(header: string[]): void {
    if (
      header.length === this.lastHeader.length &&
      header.every((l, i) => l === this.lastHeader[i])
    ) {
      return
    }
    this.lastHeader = header.slice()
    if (this.sink.setDecorationLines) this.sink.setDecorationLines(header)
  }

  private flushFooter(footer: string[], suffixRow = 0): void {
    // Append any plugin-contributed decoration suffix (e.g. LSP status)
    // to the first row of the bottom-pinned block so it shares the same
    // row as the intercom roster text (not a widget panel header above).
    const suffix = getDecorationSuffix()
    const modified = footer.slice()
    if (suffix && modified.length > 0) {
      const at = Math.min(suffixRow, modified.length - 1)
      modified[at] = modified[at]! + suffix
    }
    // Plugin-contributed tails (e.g. tps readout): append INLINE after the
    // LAST footer line's content, separated by two spaces — the same visual
    // grammar as the segments inside that line. No right-edge padding: the
    // editor clips overlong footer lines, which would truncate a padded
    // tail; inline keeps it visible and reads as part of the line.
    //
    // Why LAST: slot paint order follows manifest load order, and the
    // intercom roster is a footer slot too — it can sort before
    // quota-status. The user's mental model of "the status line" is the
    // bottom-most one (quota + context + model + sid), so tails ride there.
    const tails = getFooterTails()
    if (tails && modified.length > 0) {
      const last = modified.length - 1
      const { columns } = this.readViewport()
      if (columns === undefined) {
        modified[last] = `${modified[last]!}  ${tails}`
      } else {
        const budget = footerCells(columns)
        const base = modified[last]!
        const baseW = displayWidth(base)
        const tailsW = displayWidth(tails)
        if (baseW + 2 + tailsW <= budget) {
          modified[last] = `${base}  ${tails}`
        } else {
          const allowedBase = budget - 2 - tailsW
          modified[last] =
            allowedBase <= 0
              ? truncateDisplayWidth(tails, budget)
              : `${truncateDisplayWidth(base, allowedBase)}  ${tails}`
        }
      }
    }
    this.pushFooter(modified)
  }

  private pushFooter(modified: string[]): void {
    if (
      modified.length === this.lastFooter.length &&
      modified.every((l, i) => l === this.lastFooter[i])
    ) {
      return
    }
    this.lastFooter = modified.slice()
    if (this.sink.setFooterLines) this.sink.setFooterLines(modified)
  }
}
