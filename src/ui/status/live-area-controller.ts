/**
 * Bridges the {@link StatusBus} to an {@link EditorController}'s status row.
 *
 * Acts as a {@link StatusController} so it can be plugged into `runRepl`'s
 * existing `statusRenderer` slot. Instead of writing escape sequences to a
 * stream like {@link StatusRenderer}, it animates the spinner via a timer
 * and pushes the rendered "<glyph> <label>" string into
 * {@link EditorController.setStatus}, which paints it as the top row of the
 * compositor's live area.
 *
 * @module ui/status/live-area-controller
 */

import type { StatusBus, StatusSnapshot } from "@minimal-agent/core/host/status-bus"
import type { StatusController } from "../../repl.ts"
import { visualCellsForGlyph } from "../../terminal/nerd-glyph-width.ts"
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
import { renderToolTree, supportsTruecolor } from "./tool-tree.ts"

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
  /** Fade the `●` in truecolor. Default: from `COLORTERM`. */
  fade?: boolean
  /**
   * The label of the promote key (`ctrl+x`) for the faint promote hint on the
   * rows of calls with `promotable` set. Default: none, so no hint shows.
   */
  promoteLabel?: string | null
}

/**
 * Trailing-parens byte-count detector. Matches `(10 B)`, `(2.0 KB)`,
 * `(1.5 MB)`. Used to decide whether the label already shows the byte
 * counter (in which case the activity infix suppresses its own bytes
 * segment to avoid duplication). See `formatActivityInfix.hideBytes`.
 */
export interface LiveAreaStatusOptions {
  maxFps?: number
  spinner?: Spinner<StatusSpinnerTheme>
  spinnerTheme?: StatusSpinnerTheme
  spinnerSwitchGraceMs?: number
  now?: () => number
  /** Show the open tool calls as a live tree. See {@link LiveToolTreeOptions}. */
  toolTree?: LiveToolTreeOptions
}

/**
 * Status renderer for the persistent-editor UI: subscribes to the
 * {@link StatusBus}, animates the spinner on its own FPS-capped timer, and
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
  private readonly treeFade: boolean
  private unsubscribeTree: (() => void) | null = null
  /** The time the tree showed when a modal opened. The tree is frozen at it. */
  private pausedAt = 0
  /** The label a modal pinned. It shows while no tool call runs. */
  private pausedLabel: string | null = null
  private baseTheme: StatusSpinnerTheme
  private unsubscribe: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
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
    // Default animation cadence: 8 fps (125 ms tick) is plenty to drive
    // the 500 ms blink cycle without missing step transitions. The
    // compositor's `drawnLiveKey` content-dedup absorbs identical-glyph
    // repaints, so the cost when the spinner state hasn't changed is one
    // cheap string compare per tick — no terminal write. Setting maxFps
    // to 0 here disables the timer entirely (useful for tests).
    //
    // The same timer also drives the per-status elapsed suffix
    // (`Thinking (2s)`). At 125 ms tick the second-boundary is crossed
    // within one tick of wall-clock truth, so the suffix advances
    // smoothly.
    this.maxFps = opts.maxFps ?? 8
    this.baseTheme = opts.spinnerTheme ?? {}
    this.now = opts.now ?? (() => Date.now())
    this.tree = opts.toolTree ?? null
    this.treeFade = opts.toolTree?.fade ?? supportsTruecolor(process.env)
    this.spinnerManager = new SpinnerManager<StatusSpinnerTheme>({
      spinner: opts.spinner ?? new BlinkingNerdSpinner(),
      theme: this.baseTheme,
      notification: {},
      maxSwitchGraceMs: opts.spinnerSwitchGraceMs,
      now: opts.now,
    })
  }

  start(): void {
    if (this.unsubscribe) return
    this.unsubscribe = this.bus.subscribe(() => this.onBusUpdate())
    this.unsubscribeTree = this.tree?.tracker.subscribe(() => this.onToolCallsChanged()) ?? null
    this.onBusUpdate()
  }

  stop(): void {
    this.stopTimer()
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
    this.clock.clear()
    this.rateWindow.reset()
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
    this.pausedAt = this.now()
    this.pausedLabel = label
    this.stopTimer()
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
   * Paint the tool tree. Returns false when no call runs, so the caller
   * paints the bus status. While a modal is open the tree is paused: dim
   * `○`, no blink, the time of the moment the modal opened.
   */
  private paintTree(): boolean {
    const tree = this.tree
    if (!tree || !tree.tracker.hasRunning()) return false
    const rows = renderToolTree({
      snapshot: tree.tracker.snapshot(),
      now: this.overlayPaused ? this.pausedAt : this.now(),
      columns: tree.columns?.() ?? process.stdout.columns ?? 80,
      rows: tree.rows?.() ?? process.stdout.rows ?? 24,
      paused: this.overlayPaused,
      fade: this.treeFade,
      presentation: tree.presentation,
      cwd: tree.cwd ?? process.cwd(),
      ...(process.env.HOME ? { home: process.env.HOME } : {}),
      ...(tree.promoteLabel ? { promoteLabel: tree.promoteLabel } : {}),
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
      this.scheduleNextTick()
      return
    }
    if (!status) {
      this.spinnerManager.unmount()
      this.stopTimer()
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
    this.scheduleNextTick()
  }

  private paint(): void {
    if (this.overlayPaused) return
    if (this.paintTree()) return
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
    const now = this.now()
    const elapsedMs = this.statusStartedAt > 0 ? now - this.statusStartedAt : 0
    const suffix = formatElapsedSuffix(elapsedMs)
    // Compose the activity infix from the current bus snapshot. The 8 fps
    // spinner timer drives `paint()` already, so the byte/token/rate
    // segments tick smoothly without any new timer. The infix is empty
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

  private scheduleNextTick(): void {
    const treeActive = this.treeActive()
    if (this.timer || (!this.label && !treeActive) || this.maxFps <= 0) return
    const effectiveFps = treeActive
      ? this.maxFps
      : (this.spinnerManager.effectiveFps(this.maxFps) ?? this.maxFps)
    const delayMs = Math.max(16, Math.round(1000 / effectiveFps))
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.paintTree()) {
        this.scheduleNextTick()
        return
      }
      if (!this.label) return
      this.spinnerGlyph = this.nextGlyph()
      this.paint()
      this.scheduleNextTick()
    }, delayMs)
  }

  private stopTimer(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = null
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
