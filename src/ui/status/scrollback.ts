/**
 * Scrollback diagnostic sink — renders Warning+ events as multi-line
 * gutter-bracketed blocks in the persistent terminal scrollback.
 *
 * Sibling of {@link FileLogSink} (full RFC 5424 file log) and
 * {@link TuiDiagnosticSurface} (transient 0..2-line footer slot). The
 * three answer different questions:
 *
 *  - **File sink**: post-mortem ("what happened over the whole session?").
 *  - **TUI footer**: situational awareness ("anything wrong right now?").
 *  - **This sink**: in-flow narrative ("what just failed during this turn,
 *    in the same scroll history as the conversation?").
 *
 * Without this sink, a mid-stream API error (e.g. Anthropic's
 * `overloaded_error` returned over HTTP 200 inside the SSE body) lands
 * only in `~/.minimal-agent/logs/...` — the user sees the editor flash
 * "Sending request" then silence, with no in-context signal that
 * anything went wrong. The reports of "queries not working" with
 * "zero feedback" trace directly to that gap.
 *
 * # Visual
 *
 *   ⚠ warn   api.stream-error · 10:56:51
 *   │ overloaded_error: Overloaded
 *   ╰ request-id: req_011C000000000000000000000
 *
 *   ✗ error  auth.refresh · 10:57:02
 *   │ invalid_grant: refresh token expired
 *   ╰ hint: run `minimal-agent --login` to re-auth
 *
 * Severity chrome pulls from {@link PALETTE}:
 *   - Warning   → gold (semantic alias `warning`)
 *   - Error+    → red  (semantic alias `danger`)
 *
 * Source id renders in cyan (mirrors `ui/style/mode`'s subsystem color);
 * the timestamp and structured-data keys are dim.
 *
 * # Dedup window
 *
 * Identical `(severity, source, message)` within `dedupWindowMs`
 * (default 30 s) collapses to a single compact line:
 *
 *   ⚠ warn   api.stream-error (×3 · last 10:57:08)
 *
 * Dedup lines are themselves throttled (`dedupRepaintMinMs`, default
 * 500 ms) so a true storm — say 200 overload events in 5 s — paints at
 * most ~10 lines, not 200. A different tuple from the same source OR
 * window expiry resets the slot and the next event re-arms with a full
 * block.
 *
 * A retry chain (`api.retry`, `api.stream-stalled`) keys on the source and
 * the `error-type` attr only, with a 10 min window and one counter line at
 * most each 2 min. So 26 attempts of `stream_idle` in one turn give one
 * block and a few lines like
 * `stream_idle: attempt 14, 18m 45s lost, still retrying (×13 · last ..)`.
 * The key also holds the `curve` and `phase` attrs, so two curves never
 * merge. The recovery notice of the chain ends it, and so does the end of
 * the turn ({@link ScrollbackDiagnosticSink.endTurn}).
 *
 * A quota wait (`curve` "quota", or a `reset-at` attr) never joins a chain.
 * It always paints a full block, with the reset as a local date and time.
 *
 * # Routing
 *
 * Writes to `process.stderr` by default. In non-interactive mode that
 * lands directly in the terminal. In the live-area REPL the host
 * rebinds the writer to `Compositor.writeBlock` (see
 * `routeDiagnosticsThroughCompositor` in `startup/diagnostic-sinks.ts`).
 * The stdio interceptor (`src/ui/stdio-interceptor.ts`) would also carry
 * stderr into the compositor, but as `writeStream`, which appends at the
 * stream cursor. While a response streams, that cursor is at the end of
 * the last response row, so the block joined that row. `writeBlock` holds
 * the block until that row is complete (the next line feed of the
 * response, or the end of the turn) and then writes it on rows of its own.
 * Both surfaces preserve the warning in scroll history.
 *
 * @module ui/status/scrollback
 */

import { type DiagnosticBus, type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"
import { diagnosticKey, diagnosticText, hasDiagnosticText } from "../../logging/diagnostic-text.ts"
import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { PALETTE } from "../../terminal-kit/palette.ts"
import { formatQuotaReset } from "./format.ts"

// ---------------------------------------------------------------------------
// SGR helpers (no `c` import; these compose raw palette opens with attributes).
// ---------------------------------------------------------------------------

const paint = (open: string, s: string): string => `${open}${s}${ANSI_CODES.FG_RESET}`
const dim = (s: string): string => `${ANSI_CODES.DIM}${s}${ANSI_CODES.DIM_CLOSE}`
const bold = (open: string, s: string): string =>
  `${ANSI_CODES.BOLD}${open}${s}${ANSI_CODES.FG_RESET}${ANSI_CODES.BOLD_CLOSE}`

// ---------------------------------------------------------------------------
// Dedup state (one entry per source id)
// ---------------------------------------------------------------------------

/**
 * Sources of a retry chain. Core emits one event of each per failed attempt,
 * and the message holds the attempt number and the delay. So the generic
 * key never matches, and the gap between two attempts (a 30 s idle budget
 * plus the backoff) is longer than the generic window.
 */
export const RETRY_CHAIN_SOURCES: ReadonlySet<string> = new Set(["api.retry", "api.stream-stalled"])

/** Default dedup window of a retry chain (10 min). */
export const RETRY_CHAIN_WINDOW_MS = 600_000

/** Default minimum time between two counter lines of one retry chain (2 min). */
export const RETRY_CHAIN_REPAINT_MIN_MS = 120_000

function attrsOf(e: LogEvent): Readonly<Record<string, unknown>> {
  return e.diagnostic?.attrs ?? e.structuredData ?? {}
}

/**
 * True when the event is a quota wait: `curve` "quota", a `reset-at` attr,
 * or `phase` "waiting_for_quota". A quota wait can be days long, so the
 * user must see each one with its reset time.
 */
export function isQuotaWaitEvent(e: LogEvent): boolean {
  const attrs = attrsOf(e)
  return (
    attrs.curve === "quota" ||
    attrs["reset-at"] !== undefined ||
    attrs.phase === "waiting_for_quota"
  )
}

/** True when the event is a member of a retry chain. A quota wait is never a member. */
export function isRetryChainEvent(e: LogEvent): boolean {
  return RETRY_CHAIN_SOURCES.has(e.source) && !isQuotaWaitEvent(e)
}

function attrText(v: unknown): string {
  return typeof v === "string" ? v : ""
}

/**
 * Dedup key of an event in the scrollback sink. A retry-chain event keys on
 * severity, source, `error-type`, `curve` and `phase`, so attempt N and
 * attempt N+1 of the same error give the same key, and two curves never
 * merge. Each other event keys on severity, source and {@link diagnosticKey}.
 */
export function scrollbackDedupKey(e: LogEvent): string {
  if (isRetryChainEvent(e)) {
    const a = attrsOf(e)
    return `${e.severity}|${e.source}|chain:${attrText(a["error-type"])}|${attrText(a.curve)}|${attrText(a.phase)}`
  }
  return `${e.severity}|${e.source}|${diagnosticKey(e)}`
}

interface DedupState {
  /** Encoded dedup key ({@link scrollbackDedupKey}). */
  key: string
  count: number
  firstAt: number
  lastAt: number
  /** Wall-clock ms of the most recent paint (full OR dedup). */
  lastPaintedAt: number
}

// ---------------------------------------------------------------------------
// Public configuration
// ---------------------------------------------------------------------------

export interface ScrollbackSinkOptions {
  /**
   * Sink for the rendered block (multi-line, includes trailing newline).
   * Default: `process.stderr.write` (bound). Tests pass a string-collector.
   * The live-area REPL re-binds to the compositor's `writeBlock` through
   * {@link ScrollbackDiagnosticSink.bindWriter}.
   */
  write?: (text: string) => void

  /**
   * Window during which identical `(severity, source, message)` tuples
   * collapse into a compact `(×N)` dedup line instead of a full block.
   * Default `30_000`. Set to `0` to disable dedup entirely (every event
   * re-emits a full block).
   */
  dedupWindowMs?: number

  /**
   * Minimum spacing between consecutive dedup paints for the same
   * source. Without this, an overload storm of N events would paint N
   * dedup lines back-to-back. Default `500` ms (≈2 paints/sec max per
   * source).
   */
  dedupRepaintMinMs?: number

  /**
   * Dedup window of a retry chain ({@link RETRY_CHAIN_SOURCES}). Default
   * {@link RETRY_CHAIN_WINDOW_MS}. `dedupWindowMs: 0` disables it too.
   */
  retryChainWindowMs?: number

  /**
   * Minimum time between two counter lines of one retry chain. Default
   * {@link RETRY_CHAIN_REPAINT_MIN_MS}, so a long chain paints one block and
   * few counter lines, not one block for each attempt.
   */
  retryChainRepaintMinMs?: number

  /** Clock injection for deterministic tests. */
  now?: () => number
}

// ---------------------------------------------------------------------------
// Sink
// ---------------------------------------------------------------------------

/**
 * Diagnostic-bus sink that prints warn/error events into terminal scrollback
 * as styled chips. Per-source dedup collapses repeats inside a time window
 * into a counter repaint instead of new lines, and a buffering mode (used
 * during the startup banner) holds renderings until {@link flushBuffer} so
 * diagnostics cannot tear a box being painted.
 */
export class ScrollbackDiagnosticSink {
  private writeImpl: (text: string) => void
  private dedupWindowMs: number
  private dedupRepaintMinMs: number
  private retryChainWindowMs: number
  private retryChainRepaintMinMs: number
  private now: () => number
  private active: Map<string, DedupState> = new Map() // keyed by source
  private disposeFn: (() => void) | null = null
  /**
   * When non-null the sink is in BUFFERING mode: renderings are appended
   * to this array instead of going to `writeImpl`. {@link flushBuffer}
   * drains and switches back to pass-through.
   *
   * Wired from `src/index.ts` so any plugin-loader / auth / config
   * diagnostic that fires DURING the startup banner box doesn't tear
   * through the box mid-paint. The buffer flushes once
   * `closeStartupTree()` has committed the final `╰` row, so warnings
   * land cleanly BELOW the banner with the proper `⚠ warn ╰` chrome.
   */
  private buffer: string[] | null = null

  constructor(opts: ScrollbackSinkOptions = {}) {
    this.writeImpl = opts.write ?? ((s: string) => void process.stderr.write(s))
    this.dedupWindowMs = opts.dedupWindowMs ?? 30_000
    this.dedupRepaintMinMs = opts.dedupRepaintMinMs ?? 500
    this.retryChainWindowMs = opts.retryChainWindowMs ?? RETRY_CHAIN_WINDOW_MS
    this.retryChainRepaintMinMs = opts.retryChainRepaintMinMs ?? RETRY_CHAIN_REPAINT_MIN_MS
    this.now = opts.now ?? (() => Date.now())
  }

  /**
   * Enter buffering mode. Subsequent renderings are queued in memory
   * instead of being written. Idempotent (calling twice does nothing).
   */
  startBuffering(): void {
    if (this.buffer === null) this.buffer = []
  }

  /**
   * Drain the buffered renderings through `writeImpl` (preserving order)
   * and exit buffering mode. Idempotent: if no buffer was active, this
   * is a no-op. Safe to call from `finally` blocks.
   */
  flushBuffer(): void {
    const buffered = this.buffer
    if (buffered === null) return
    this.buffer = null
    for (const chunk of buffered) {
      try {
        this.writeImpl(chunk)
      } catch {
        // Same isolation policy as the rest of the sink: a misbehaving
        // writer must not break drainage of the remaining entries.
      }
    }
  }

  /**
   * True iff the sink is currently buffering. Exposed for tests; callers
   * shouldn't need this — use start/flush in symmetric pairs.
   */
  isBuffering(): boolean {
    return this.buffer !== null
  }

  /** Subscribe to a bus. Idempotent. */
  attach(bus: DiagnosticBus): void {
    if (this.disposeFn) return
    this.disposeFn = bus.on("*", (e) => this.onEvent(e))
  }

  /** Unsubscribe. Idempotent. */
  detach(): void {
    this.disposeFn?.()
    this.disposeFn = null
  }

  /**
   * Rebind the writer. The live-area REPL binds the compositor's
   * `writeBlock`, so a block is written on rows of its own once the open row
   * of a streamed response is complete, instead of joining that row.
   * Optional: the default stderr writer works in non-interactive mode.
   *
   * @param write - Receives each rendered chunk (multi-line, trailing newline).
   * @returns A function that puts the previous writer back. It does nothing
   *   when another `bindWriter` call replaced this writer in the meantime.
   */
  bindWriter(write: (text: string) => void): () => void {
    const previous = this.writeImpl
    this.writeImpl = write
    return () => {
      if (this.writeImpl === write) this.writeImpl = previous
    }
  }

  /** Reset the dedup state. Tests and rare manual recoveries. */
  resetDedup(): void {
    this.active.clear()
  }

  /**
   * End each open retry chain. The host calls it when a turn ends, also a
   * turn that ends with no recovery notice. So the next failure starts a new
   * chain with a full block, not a counter line of an old chain.
   */
  endTurn(): void {
    for (const source of RETRY_CHAIN_SOURCES) this.active.delete(source)
  }

  /**
   * Direct event injection. The bus-attach path funnels here too;
   * exposed for tests so they don't need to wire a bus.
   */
  onEvent(e: LogEvent): void {
    const chain = isRetryChainEvent(e)
    // The recovery notice of a retry chain ends the chain. The next failure
    // starts a new chain with a full block.
    if (chain && e.severity > Severity.Warning) {
      if (attrsOf(e).recovery !== undefined) this.active.delete(e.source)
      return
    }
    // Only Warning and worse land in scrollback. File sink covers the
    // long tail (Notice/Info/Debug); the footer slot subscribes to its
    // own gating in TuiDiagnosticSurface.
    if (e.severity > Severity.Warning) return

    const key = scrollbackDedupKey(e)
    const tsNow = this.now()
    const existing = this.active.get(e.source)
    const windowMs = chain ? this.retryChainWindowMs : this.dedupWindowMs
    const repaintMinMs = chain ? this.retryChainRepaintMinMs : this.dedupRepaintMinMs

    // A quota wait never folds: each one paints a full block with its reset.
    const sameTuple =
      !isQuotaWaitEvent(e) &&
      existing !== undefined &&
      existing.key === key &&
      this.dedupWindowMs > 0 &&
      windowMs > 0 &&
      tsNow - existing.lastAt <= windowMs

    if (sameTuple && existing !== undefined) {
      existing.count += 1
      existing.lastAt = tsNow
      // Throttle dedup paints so a storm doesn't fill scrollback with
      // identical (×N) lines. The count keeps climbing; the next paint
      // after the cooldown reflects the true total.
      if (tsNow - existing.lastPaintedAt >= repaintMinMs) {
        existing.lastPaintedAt = tsNow
        this.emit(`${chain ? renderRetryChainLine(e, existing) : renderDedupLine(e, existing)}\n`)
      }
      return
    }

    this.active.set(e.source, {
      key,
      count: 1,
      firstAt: tsNow,
      lastAt: tsNow,
      lastPaintedAt: tsNow,
    })
    this.emit(`${renderBlock(e, tsNow)}\n`)
  }

  /**
   * Route a rendered chunk through the buffer (when active) or the
   * writer. Centralized so the buffering policy can't drift between
   * the full-block and dedup-line paths.
   */
  private emit(chunk: string): void {
    if (this.buffer !== null) {
      this.buffer.push(chunk)
      return
    }
    this.writeImpl(chunk)
  }
}

// ---------------------------------------------------------------------------
// Rendering — pure functions, exported for tests
// ---------------------------------------------------------------------------

/** Format an epoch-ms timestamp as local-time `HH:MM:SS`. */
export function formatScrollbackTs(ms: number): string {
  const d = new Date(ms)
  const h = String(d.getHours()).padStart(2, "0")
  const m = String(d.getMinutes()).padStart(2, "0")
  const s = String(d.getSeconds()).padStart(2, "0")
  return `${h}:${m}:${s}`
}

/**
 * Severity chrome: icon glyph, padded word (5 chars for visual
 * alignment when both kinds appear), and the gutter/word color.
 */
export function scrollbackSeverityChrome(sev: Severity): {
  icon: string
  word: string
  color: string
} {
  if (sev === Severity.Warning) {
    return { icon: "⚠", word: "warn ", color: PALETTE.gold }
  }
  const word =
    sev === Severity.Error
      ? "error"
      : sev === Severity.Critical
        ? "crit "
        : sev === Severity.Alert
          ? "alert"
          : "emerg"
  return { icon: "✗", word, color: PALETTE.red }
}

/**
 * Render a full multi-line block (head + body rows + close arm). A quota
 * wait with a `reset-at` attr gets one more row with the reset as a local
 * date and time and the time left.
 */
export function renderBlock(e: LogEvent, nowMs: number = e.ts): string {
  const { icon, word, color } = scrollbackSeverityChrome(e.severity)
  const head =
    `  ${paint(color, icon)} ${bold(color, word)} ` +
    `${paint(PALETTE.cyan, e.source)} ${dim(`· ${formatScrollbackTs(e.ts)}`)}`

  const body: string[] = []
  // Split the message on real newlines so each line carries its own
  // gutter prefix. Long single lines still wrap naturally in the
  // terminal (without continuation), matching console.error behavior.
  // An empty message prints no empty first row: the registry text leads
  // when a renderer exists, else only the data rows (or the fallback text
  // when there are none).
  const text = diagnosticText(e)
  const dataRows = e.structuredData
    ? Object.entries(e.structuredData).map(([k, v]) => `${dim(`${k}:`)} ${String(v)}`)
    : []
  const showText =
    e.message !== "" ||
    (text !== "" && (hasDiagnosticText(e.diagnostic?.source ?? "") || dataRows.length === 0))
  if (showText) {
    for (const line of text.split("\n")) {
      body.push(line)
    }
  }
  body.push(...dataRows)
  const resetAt = attrsOf(e)["reset-at"]
  if (typeof resetAt === "number" && Number.isFinite(resetAt)) {
    body.push(`waiting for quota reset at ${formatQuotaReset(resetAt, nowMs)}`)
  }

  const out: string[] = [head]
  for (let i = 0; i < body.length; i++) {
    const arm = i === body.length - 1 ? "╰" : "│"
    out.push(`  ${paint(color, arm)} ${body[i]}`)
  }
  return out.join("\n")
}

/** Render the compact `(×N · last HH:MM:SS)` dedup line. */
export function renderDedupLine(e: LogEvent, state: DedupState): string {
  const { icon, word, color } = scrollbackSeverityChrome(e.severity)
  return (
    `  ${paint(color, icon)} ${bold(color, word)} ` +
    `${paint(PALETTE.cyan, e.source)} ` +
    dim(`(×${state.count} · last ${formatScrollbackTs(state.lastAt)})`)
  )
}

/** Format a span of ms as `1h 2m 3s`, `18m 45s` or `9s`. */
export function formatChainSpan(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

/**
 * Render the counter line of a retry chain, for example
 * `⚠ warn api.retry stream_idle: attempt 14, 18m 45s lost, still retrying (×13 · last 11:02:03)`.
 * The attempt number comes from the `attempt` attr when core sets it.
 */
export function renderRetryChainLine(e: LogEvent, state: DedupState): string {
  const { icon, word, color } = scrollbackSeverityChrome(e.severity)
  const attrs = attrsOf(e)
  const type = typeof attrs["error-type"] === "string" ? attrs["error-type"] : "retry"
  const attempt = typeof attrs.attempt === "number" ? `attempt ${attrs.attempt}, ` : ""
  const lost = formatChainSpan(state.lastAt - state.firstAt)
  return (
    `  ${paint(color, icon)} ${bold(color, word)} ` +
    `${paint(PALETTE.cyan, e.source)} ` +
    `${type}: ${attempt}${lost} lost, still retrying ` +
    dim(`(×${state.count} · last ${formatScrollbackTs(state.lastAt)})`)
  )
}

// ---------------------------------------------------------------------------
// NOTE (S34 Phase 2, Cluster 1c): core's `StructuredData` re-export that
// used to live here was dropped on the move, not carried over. It is a
// type-only convenience alias for `Readonly<Record<string, string | number
// | boolean>>`, deliberately NOT part of the public
// `@minimal-agent/core/host/diagnostics` surface (only the boot-time
// `getDiagnosticBus`/`createDiagnosticBus`/`Severity`/`Facility`/
// `DiagnosticBus`/`LogEvent` half is exported). Confirmed by a repo-wide
// search that nothing imports `StructuredData` from this module
// specifically (every other consumer reaches core's `src/bus/
// diagnostic-bus.ts` directly and stays in core) — safe to drop rather than
// reimplement a type nobody here uses.
// ---------------------------------------------------------------------------
