/**
 * Bridges the {@link StatusBus} to an {@link EditorController}'s status row.
 *
 * Acts as a {@link StatusController} so it can be plugged into `runRepl`'s
 * existing `statusRenderer` slot. Instead of writing escape sequences to a
 * stream like {@link StatusRenderer}, it animates the spinner on the frame
 * clock (`../frame-clock.ts`) and pushes the rendered "<glyph> <label>"
 * string into {@link EditorController.setStatus}, which paints it as the top
 * row of the compositor's live area.
 *
 * Time: all time text (`Thinking (3s)`, the tool tree times, the blink of
 * the tree dots) renders with the frame time `T` floored to the second. A
 * frame of the clock gives `T`. An event paint (a bus update, a call start
 * or end) uses the real time floored to the second. Thus the time text
 * changes only on the wall-clock second, in the same paint as the clocks of
 * the live-area slots. The shown time never goes back (see `shownTime`),
 * except one time at a wall-clock step back.
 *
 * @module ui/status/live-area-controller
 */

import type { StatusBus, StatusSnapshot } from "@minimal-agent/core/host/status-bus"
import type { StatusController } from "../../repl.ts"
import { visualCellsForGlyph } from "../../terminal/nerd-glyph-width.ts"
import { FrameClock, floorSec, reportFrameClockError } from "../frame-clock.ts"
import {
  BlinkingNerdSpinner,
  type Spinner,
  SpinnerManager,
  type SpinnerNotification,
} from "../spinner/index.ts"

import {
  displayLabelFor,
  EntryClock,
  formatActivityInfix,
  formatElapsedSuffix,
  LABEL_BYTES_RE,
  RateWindow,
} from "./format.ts"
import type { StatusSpinnerTheme } from "./line-renderer.ts"
import type { ToolCallTracker } from "./tool-calls.ts"
import { renderToolTree } from "./tool-tree.ts"

interface EditorStatusSink {
  setStatus(text: string | readonly string[] | null): void
}

/** The notification id of the bus row that a tool call opens (`statusRowFor`). */
const TOOL_ROW_NOTIFICATION_ID = "tool.running"

/**
 * The live tool tree of the status slot. With it, the controller shows the
 * open tool calls of the tracker as rows (see `./tool-tree.ts`), and no bus
 * row of a tool call. Without it, a tool call shows as one bus row.
 */
export interface LiveToolTreeOptions {
  /** The open tool calls: the one source of truth. */
  tracker: ToolCallTracker
  /** The CLI tool presentation map: icon and color of each tool. */
  presentation: ReadonlyMap<string, import("../tool-transcript/format.ts").ToolPresentation>
  /** The dir that paths are shown relative to. Default: `process.cwd()`. */
  cwd?: string
  /** The terminal width. Default: `process.stdout.columns`, else 80. */
  columns?: () => number
  /** The terminal height. Default: `process.stdout.rows`, else 24. */
  rows?: () => number
}

/**
 * The periods (ms) of the spinner frames. Each one divides 1000, so all
 * frames are on the one aligned grid of the frame clock.
 */
const FRAME_PERIODS_MS = [125, 200, 250, 500, 1000] as const

/** The grid period for an animation of `fps` frames per second. */
export function framePeriodFor(fps: number): number {
  const want = fps > 0 ? 1000 / fps : 1000
  for (const period of FRAME_PERIODS_MS) if (period >= want - 1e-6) return period
  return 1000
}

/**
 * Trailing-parens byte-count detector. Matches `(10 B)`, `(2.0 KB)`,
 * `(1.5 MB)`. Used to decide whether the label already shows the byte
 * counter (in which case the activity infix suppresses its own bytes
 * segment to avoid duplication). See `formatActivityInfix.hideBytes`.
 */
export interface LiveAreaStatusOptions {
  /** The highest spinner frame rate. `0`: no frame timer (tests). Default 8. */
  maxFps?: number
  /**
   * The shared frame clock of the live area. Default: an own clock on the
   * real timers (when `maxFps > 0`).
   */
  frameClock?: FrameClock
  spinner?: Spinner<StatusSpinnerTheme>
  spinnerTheme?: StatusSpinnerTheme
  spinnerSwitchGraceMs?: number
  now?: () => number
  /** Show the open tool calls as a live tree. See {@link LiveToolTreeOptions}. */
  toolTree?: LiveToolTreeOptions
}

/**
 * Status renderer for the persistent-editor UI: subscribes to the
 * {@link StatusBus}, animates the spinner on the shared frame clock, and
 * pushes the composed status line into the editor's status row instead of
 * writing escape sequences. Suspends cleanly while a modal overlay owns the
 * screen.
 */
export class LiveAreaStatusController implements StatusController {
  private readonly bus: StatusBus
  private readonly editor: EditorStatusSink
  private readonly maxFps: number
  private readonly spinnerManager: SpinnerManager<StatusSpinnerTheme>
  private readonly now: () => number
  private readonly tree: LiveToolTreeOptions | null
  private readonly frameClock: FrameClock | null
  /** Removes the frame subscription. `null`: not subscribed. */
  private unsubscribeFrame: (() => void) | null = null
  /** The period of the frame subscription. */
  private framePeriod = 0
  /** The frame time for the spinner glyph during a frame commit. */
  private spinnerNow: number | null = null
  /** The newest frame time that a paint showed. See {@link shownTime}. */
  private lastShownT = Number.NEGATIVE_INFINITY
  private unsubscribeTree: (() => void) | null = null
  /** The time the tree showed when a modal opened. The tree is frozen at it. */
  private pausedAt = 0
  /** The label a modal pinned. It shows while no tool call runs. */
  private pausedLabel: string | null = null
  private baseTheme: StatusSpinnerTheme
  private unsubscribe: (() => void) | null = null
  private label: string | null = null
  private spinnerGlyph = ""
  private suspended = false
  /** Set while a blocking overlay (modal) owns the screen; see pauseForOverlay. */
  private overlayPaused = false
  /**
   * Identity of the entry on top of the bus, and when that entry was first
   * seen. Start times are kept PER ENTRY ({@link EntryClock}):
   * - `update()` on one handle keeps its id, so `Sending request` then
   *   `Receiving stream` share one counter;
   * - a new `bus.create()` (new id) starts at 0, so two consecutive
   *   `Running Bash` rows each count from 0;
   * - an entry that comes back on top (the turn's `Thinking` row after a
   *   request or tool row clears) resumes its own count instead of
   *   restarting at 0.
   * The clock is forgotten when the bus empties or the controller stops.
   */
  private statusId: number | null = null
  private statusStartedAt = 0
  private readonly clock = new EntryClock()
  /** Sliding-window rate for the activity infix (see {@link RateWindow}). */
  private readonly rateWindow = new RateWindow()
  /**
   * Visual cell width of the canonical icon for the current spinner
   * frame. Stays the same across on-frame (colorized glyph) and
   * off-frame (whitespace pad) of one icon, so the gap-after-glyph
   * the paint emits doesn't jiggle on blink. Sourced from the spinner
   * frame's `iconCells` hint when present; falls back to
   * `visualCellsForGlyph(glyph)` for spinners that predate the field.
   */
  private spinnerIconCells: 1 | 2 = 1

  constructor(bus: StatusBus, editor: EditorStatusSink, opts: LiveAreaStatusOptions = {}) {
    this.bus = bus
    this.editor = editor
    // The spinner frames come from the frame clock, at most `maxFps` per
    // second. `maxFps: 0` disables the frame timer (useful for tests). The
    // compositor's `drawnLiveKey` content-dedup absorbs identical frames.
    this.maxFps = opts.maxFps ?? 8
    this.baseTheme = opts.spinnerTheme ?? {}
    this.now = opts.now ?? (() => Date.now())
    this.tree = opts.toolTree ?? null
    this.frameClock =
      opts.frameClock ??
      (this.maxFps > 0
        ? new FrameClock({ now: this.now, onError: (e, src) => reportFrameClockError(e, src) })
        : null)
    this.spinnerManager = new SpinnerManager<StatusSpinnerTheme>({
      spinner: opts.spinner ?? new BlinkingNerdSpinner(),
      theme: this.baseTheme,
      notification: {},
      maxSwitchGraceMs: opts.spinnerSwitchGraceMs,
      // A frame commit renders the glyph at the frame time, so each frame
      // moves the blink by exactly one step. Else the real time.
      now: () => this.spinnerNow ?? this.now(),
    })
  }

  start(): void {
    if (this.unsubscribe) return
    this.unsubscribe = this.bus.subscribe(() => this.onBusUpdate())
    this.unsubscribeTree = this.tree?.tracker.subscribe(() => this.onToolCallsChanged()) ?? null
    this.onBusUpdate()
  }

  stop(): void {
    this.stopFrames()
    if (this.unsubscribe) {
      this.unsubscribe()
      this.unsubscribe = null
    }
    this.unsubscribeTree?.()
    this.unsubscribeTree = null
    this.spinnerManager.unmount()
    this.editor.setStatus(null)
    this.label = null
    this.statusId = null
    this.statusStartedAt = 0
    this.lastShownT = Number.NEGATIVE_INFINITY
    this.clock.clear()
    this.rateWindow.reset()
  }

  /**
   * The frame time that a paint shows: `T` (default: the real time) floored
   * to the second, but never older than the last shown time. A frame timer
   * that is late can commit the frame before the second of an event paint
   * (`4s -> 3s -> 4s`). This guard stops that. A frame more than one second
   * older is a wall-clock step back: then the time steps back one time.
   */
  private shownTime(T?: number): number {
    const t = floorSec(T ?? this.now())
    if (t > this.lastShownT || t < this.lastShownT - 1000) this.lastShownT = t
    return this.lastShownT
  }

  /**
   * No-op for the live-area path: the compositor already redraws the status
   * row atomically alongside every stream chunk, so there's nothing to
   * "suspend" the way the line-mode StatusRenderer needs to.
   */
  suspend(): void {
    this.suspended = true
  }

  resume(): void {
    if (!this.suspended) return
    this.suspended = false
    if (this.label) this.paint()
  }

  /**
   * Pause the activity row while a blocking overlay (e.g. an ask-user modal)
   * owns the screen. Stops the spinner timer and pins `label` (or clears the
   * row when `null`) so a stale "Thinking (Ns)" doesn't keep ticking above a
   * modal that has paused the agent. Bus updates are ignored until
   * {@link resumeFromOverlay}. Distinct from {@link suspend} (line-mode abort).
   */
  pauseForOverlay(label: string | null): void {
    this.overlayPaused = true
    this.pausedAt = this.shownTime()
    this.pausedLabel = label
    this.stopFrames()
    // Open tool calls show as a paused tree: dim `○`, no blink, frozen time.
    if (!this.paintTree()) this.editor.setStatus(label)
  }

  /** Re-sync the activity row from the bus after an overlay closes. */
  resumeFromOverlay(): void {
    if (!this.overlayPaused) return
    this.overlayPaused = false
    this.pausedLabel = null
    this.onBusUpdate()
  }

  /** True when the tree has at least one running call to show. */
  private treeActive(): boolean {
    return this.tree?.tracker.hasRunning() === true
  }

  /**
   * Paint the tool tree at the frame time `T` (default: the real time
   * floored to the second). Returns false when no call runs, so the caller
   * paints the bus status. While a modal is open the tree is paused: dim
   * `○`, no blink, the time of the moment the modal opened.
   */
  private paintTree(T?: number): boolean {
    const tree = this.tree
    if (!tree || !tree.tracker.hasRunning()) return false
    const rows = renderToolTree({
      snapshot: tree.tracker.snapshot(),
      now: this.overlayPaused ? this.pausedAt : this.shownTime(T),
      columns: tree.columns?.() ?? process.stdout.columns ?? 80,
      rows: tree.rows?.() ?? process.stdout.rows ?? 24,
      paused: this.overlayPaused,
      presentation: tree.presentation,
      cwd: tree.cwd ?? process.cwd(),
      ...(process.env.HOME ? { home: process.env.HOME } : {}),
    })
    this.editor.setStatus(rows)
    return true
  }

  /** The open tool calls changed: a call queued, started or ended. */
  private onToolCallsChanged(): void {
    if (this.overlayPaused) {
      // A modal is open. Show the change, but keep the pause: no timer.
      if (!this.paintTree()) this.editor.setStatus(this.pausedLabel)
      return
    }
    this.onBusUpdate()
  }

  /** The top bus status, without the row of a tool call when the tree shows calls. */
  private visibleStatus(): StatusSnapshot | null {
    const status = this.bus.currentStatus()
    if (this.tree && status?.notificationId === TOOL_ROW_NOTIFICATION_ID) return null
    return status
  }

  private onBusUpdate(): void {
    // While an overlay (modal) is up the agent is blocked; ignore bus churn so
    // the pinned paused-row isn't clobbered by a late spinner/status update.
    if (this.overlayPaused) return
    const status = this.visibleStatus()
    this.label = status?.label ?? null
    if (this.paintTree()) {
      // The open tool calls own the slot. The bus row waits under them.
      this.syncFrames()
      return
    }
    if (!status) {
      this.spinnerManager.unmount()
      this.stopFrames()
      this.editor.setStatus(null)
      this.statusId = null
      this.statusStartedAt = 0
      this.clock.clear()
      this.rateWindow.reset()
      return
    }
    // Per-entry start time: see `statusId` / `clock` above. A row counts
    // from the time it is first seen.
    if (status.id !== this.statusId) {
      this.statusId = status.id
      this.statusStartedAt = this.clock.startOf(status.id, this.now())
    }
    this.spinnerManager.ensureMounted()
    this.spinnerManager.setNotification(this.toNotification(status))
    this.spinnerManager.setTheme(
      (status.spinnerTheme as StatusSpinnerTheme | undefined) ?? this.baseTheme,
    )
    this.spinnerGlyph = this.nextGlyph()
    this.paint()
    this.syncFrames()
  }

  /** Paint the status row. `T`: the frame time (default: an event paint). */
  private paint(T?: number): void {
    if (this.overlayPaused) return
    if (this.paintTree(T)) return
    if (!this.label) {
      this.editor.setStatus(null)
      return
    }
    // Gap mirrors the *canonical icon's* visual cell width — sourced
    // from `spinnerIconCells` (the `SpinnerRenderFrame.iconCells` hint,
    // stable across on-frame and off-frame), NOT from inspecting the
    // current slot. Inspecting the slot would mis-measure the off-frame
    // (whose glyph is whitespace and reads as 1 cell even when the
    // on-frame icon is 2-cell PUA), causing the label column to jiggle
    // by 1 cell on every blink. With the hint, the gap stays put:
    //   - 1-cell icon (●, rotor frame): 1 ASCII space → 2 cells before label
    //   - 2-cell icon (PUA Nerd glyph with probed cells=2): 2 ASCII spaces
    //     → 4 cells before label (icon spans cells 0-1, gap is cells 2-3)
    // In both cases there's exactly one cell of breathing room between
    // the icon's right edge and the label's left edge.
    const slot = this.spinnerGlyph || " "
    const iconCells = this.spinnerIconCells
    const gap = iconCells === 2 ? "  " : " "
    // Append the faint elapsed suffix (e.g. " \x1b[2m(2s)\x1b[22m").
    // Empty string under 1s, then ticks per second. The compositor's
    // `drawnLiveKey` content-dedup absorbs paints where neither glyph
    // nor seconds-bucket changed, so cost is one string compare.
    // 1 Hz text: the frame time floored to the second, so the text changes
    // only on the whole-second frames, with the slot clocks. The rate and
    // the stall verdict use the real time.
    const now = this.now()
    const shownNow = this.shownTime(T ?? now)
    // TODO: use a monotonic start time, so a wall step back does not clamp the elapsed time to 0.
    const elapsedMs = this.statusStartedAt > 0 ? Math.max(0, shownNow - this.statusStartedAt) : 0
    const suffix = formatElapsedSuffix(elapsedMs)
    // Compose the activity infix from the current bus snapshot. The frame
    // clock drives `paint()` already, so the byte/token/rate segments tick
    // without any new timer. The infix is empty
    // when no activity is attached (back-compat with code paths that
    // never publish bytes — e.g. local tool execution without streaming).
    // `hideBytes` is set when the label already ends with `(N B)` /
    // `(N KB)` / `(N MB)` so we don't double-render the byte counter
    // (today's `Calling Write: streaming input (10 B)` pattern from
    // client.ts uses this).
    const status = this.visibleStatus()
    // Core reports the open content block as a fact; the words are ours.
    const label = displayLabelFor(this.label, status?.activity)
    const labelHasBytes = LABEL_BYTES_RE.test(label)
    const infix = formatActivityInfix(status?.activity, {
      now,
      displayNow: shownNow,
      entryStartedAt: this.statusStartedAt,
      hideBytes: labelHasBytes,
      rateWindow: this.rateWindow,
      ...(status ? { entryId: status.id } : {}),
    })
    this.editor.setStatus(`${slot}${gap}${label}${infix}${suffix}`)
  }

  private toNotification(status: StatusSnapshot): SpinnerNotification {
    return {
      notificationId: status.notificationId,
      category: status.category,
    }
  }

  /**
   * Subscribe to the frame clock at the period that the shown content needs:
   * 1000 ms for the tool tree, the spinner period for a status row. No
   * content, no subscription (no timer).
   */
  private syncFrames(): void {
    const period = this.wantedPeriod()
    if (period === this.framePeriod && this.unsubscribeFrame) return
    this.stopFrames()
    if (period === 0 || !this.frameClock) return
    this.framePeriod = period
    this.unsubscribeFrame = this.frameClock.subscribe({
      periodMs: period,
      commit: (T) => this.onFrame(T),
      // A wall-clock step back: the old frame times are not newer.
      rebase: () => {
        this.lastShownT = Number.NEGATIVE_INFINITY
      },
    })
  }

  /** The frame period in ms, or 0 when nothing animates. */
  private wantedPeriod(): number {
    if (this.overlayPaused || this.maxFps <= 0) return 0
    if (this.treeActive()) return 1000
    if (!this.label) return 0
    return framePeriodFor(this.spinnerManager.effectiveFps(this.maxFps) ?? this.maxFps)
  }

  /** One frame of the clock: paint with the frame time `T`. */
  private onFrame(T: number): void {
    if (this.overlayPaused) return
    if (this.paintTree(T)) {
      this.syncFrames()
      return
    }
    if (!this.label) {
      this.stopFrames()
      return
    }
    this.spinnerNow = T
    try {
      this.spinnerGlyph = this.nextGlyph()
    } finally {
      this.spinnerNow = null
    }
    this.paint(T)
    this.syncFrames()
  }

  private stopFrames(): void {
    this.unsubscribeFrame?.()
    this.unsubscribeFrame = null
    this.framePeriod = 0
  }

  /**
   * Pull the next frame from the spinner manager and stash both the
   * glyph and the icon's visual cell width for the next `paint()`.
   * Returns the glyph string for caller-readability.
   */
  private nextGlyph(): string {
    const frame = this.spinnerManager.render(this.maxFps)
    if (!frame) {
      this.spinnerIconCells = 1
      return ""
    }
    // Prefer the spinner-supplied hint (stable across on/off frames).
    // Fall back to inspecting the glyph for spinners that predate the
    // field. Off-frame glyphs are whitespace pads -- their codepoint
    // is " " which `visualCellsForGlyph` reports as 1 cell, so without
    // the hint the off-frame disagrees with the on-frame on a wide
    // icon. The hint fixes that.
    this.spinnerIconCells =
      frame.iconCells != null ? frame.iconCells : visualCellsForGlyph(frame.glyph)
    return frame.glyph
  }
}
