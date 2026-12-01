/**
 * Non-interactive output-mode helpers for the CLI `--print` / `--json` paths.
 *
 * A pure, host-free module: no `process.stdout` writes, no host imports, no
 * side effects. Every function maps inputs to a string (or a value), so the
 * host adapter (CLI `--print` / `--json`, a test harness, a future SDK
 * consumer) decides where bytes actually go. This keeps the decision of
 * "what to render" in the functional core and the decision of "where to
 * write it" in the imperative shell.
 *
 * Behavioral model mirrors Codex's non-interactive surface:
 *   - `--json` selects a machine-readable JSONL event stream (one
 *     {@link AgentEvent} per line) regardless of TTY.
 *   - human mode renders progress to stderr and the final answer to stdout.
 *   - the final answer is printed to stdout only when stdout is NOT a TTY
 *     (piped / redirected), matching Codex's
 *     `should_print_final_message_to_stdout`: interactive runs already showed
 *     the answer in the transcript, so re-printing it would double it.
 *
 * Design principles (from software-best-design-patterns):
 *   - Functional core, imperative shell: these are pure transforms.
 *   - Single source of truth for event types: {@link AgentEvent} and
 *     {@link EventSink} come type-only from `@minimal-agent/core/sdk/events`.
 *     This file never defines them again.
 *
 * @module print-mode
 */

import type {
  AgentEvent,
  JobDeliveredEvent,
  JobSettledEvent,
  JobWaitEvent,
  StatusEvent,
} from "@minimal-agent/core/sdk/events"
import { serializeEvent } from "@minimal-agent/core/sdk/events"
import { errorEventText } from "./startup/core-text.ts"
import { turnNoticePlainText } from "./startup/turn-notice-text.ts"
import { formatDuration } from "./ui/format/time.ts"

// ---------------------------------------------------------------------------
// Output mode
// ---------------------------------------------------------------------------

/**
 * The non-interactive output mode. `human` renders progress + a final answer
 * for a person reading a terminal or a log; `json` emits a JSONL event stream
 * for a program to parse.
 */
export type OutputMode = "human" | "json"

/**
 * Resolved options for a non-interactive run. `mode` is the selected output
 * mode; `outputSchema`, when present, is a JSON Schema object the host uses
 * to constrain / validate the model's final structured answer (Codex
 * `--output-schema`). The schema is carried, not interpreted, here.
 */
export interface PrintModeOptions {
  mode: OutputMode
  outputSchema?: object
}

// ---------------------------------------------------------------------------
// Mode selection
// ---------------------------------------------------------------------------

/**
 * Pick the output mode from the CLI flags + terminal shape.
 *
 * `--json` always wins: a caller that asked for machine output gets JSONL
 * even on a TTY. Otherwise the mode is `human`. (TTY-ness does not change the
 * MODE; it changes whether the final answer is echoed to stdout — see
 * {@link shouldPrintFinalToStdout}.)
 */
export function selectOutputMode(opts: { isTTY: boolean; jsonFlag: boolean }): OutputMode {
  return opts.jsonFlag ? "json" : "human"
}

/**
 * Whether the final assistant message should be written to stdout.
 *
 * Mirrors Codex `should_print_final_message_to_stdout`: in `json` mode the
 * final answer is already carried by the event stream, so we do not also
 * print it as prose. In `human` mode we print it to stdout only when stdout
 * is NOT a TTY (piped or redirected) — an interactive transcript already
 * showed it, and re-printing would duplicate the answer.
 */
export function shouldPrintFinalToStdout(opts: { mode: OutputMode; isTTY: boolean }): boolean {
  if (opts.mode === "json") return false
  return !opts.isTTY
}

// ---------------------------------------------------------------------------
// Final message
// ---------------------------------------------------------------------------

/**
 * Format the run's final assistant message for the chosen mode.
 *
 * - `human`: the text trimmed of trailing whitespace, with exactly one
 *   trailing newline (so piping into a file ends cleanly). An empty / blank
 *   answer yields the empty string (nothing to print).
 * - `json`: a single terminal {@link AgentEvent} of type `item_completed`
 *   (itemType `text`) serialized as one JSONL line, so a `--json` consumer
 *   sees the final answer as a normal event rather than as out-of-band prose.
 */
export function formatFinalMessage(text: string, mode: OutputMode): string {
  if (mode === "json") {
    const event: AgentEvent = {
      type: "item_completed",
      itemType: "text",
      id: "final",
      text,
    }
    return serializeEvent(event)
  }
  const trimmed = text.replace(/\s+$/u, "")
  return trimmed.length === 0 ? "" : `${trimmed}\n`
}

// ---------------------------------------------------------------------------
// Per-event rendering
// ---------------------------------------------------------------------------

/**
 * Render one structured event as a single JSONL line for `--json` mode.
 *
 * Thin wrapper over {@link serializeEvent} so a host can route every event
 * through one rendering entry point. The returned string already ends in a
 * newline; concatenating successive calls yields a valid JSON Lines stream.
 */
export function renderJsonEvent(event: AgentEvent): string {
  return serializeEvent(event)
}

/**
 * Render one structured event as a short, human-readable progress line for
 * `human` mode (written to stderr by the host, NOT stdout). Returns the empty
 * string for events that carry no useful progress signal, so the host can
 * skip empty writes.
 *
 * The exhaustive `switch (event.type)` narrows the discriminated union; the
 * `_exhaustive: never` default makes a newly-added event variant a compile
 * error here until it is handled.
 */
export function renderHumanProgressLine(event: AgentEvent): string {
  switch (event.type) {
    case "turn_started":
      return `· turn ${event.turn} started`
    case "item_started":
      return `· ${event.itemType} …`
    case "item_completed": {
      if (event.itemType === "tool_use") {
        return `· tool ${event.text ?? "?"}`
      }
      // text / thinking: a completed item is not itself progress-worthy
      return ""
    }
    case "text_delta":
    case "thinking_delta":
    case "retry-boundary":
    case "block_started":
    case "block_stopped":
      // Per-token deltas and their block edges are the realtime `stream-json` surface, not a human
      // progress line: rendering one line per token would flood stderr. The
      // completed item (or the streamed stdout) carries the body.
      return ""
    case "tool_result": {
      const status = event.isError ? "error" : "ok"
      return `· ${event.name} → ${status}`
    }
    case "turn_completed": {
      const { inputTokens, outputTokens } = event.usage
      const stop = event.stopReason ?? "—"
      return `· turn ${event.turn} done (${stop}; in ${inputTokens} / out ${outputTokens})`
    }
    case "notice": {
      // Reuse the core's style-free one-liner: `human` progress lines are
      // plain text, and the fallback formatter is exactly that.
      const marker = event.notice.severity === "error" ? "✗" : "·"
      return `${marker} ${turnNoticePlainText(event.notice)}`
    }
    case "error":
      const text = errorEventText(event)
      return event.hint ? `✗ ${text}\n  hint: ${event.hint}` : `✗ ${text}`
    case "status":
      return renderStatusLine(event)
    case "ask_user":
      // The `human` progress line has no modal; a host without an `askUser`
      // port already got an `ask_denied` notice (handled above).
      return `· waiting for an answer: ${event.title}`
    case "user_message":
      // The transcript / history already shows the prompt; no separate line.
      return ""
    case "tool_call":
      return `· ${event.toolName} ${event.inputSummary}`
    case "tool_output":
      // Opt-in, high-volume (S19): not a human progress line.
      return ""
    case "quota":
      return ""
    case "run_finished":
      return `· run ${event.outcome}`
    case "tool_call_promoted":
      return `· ${event.tool} moved to the background as ${event.jobId} (${event.trigger})`
    case "job_settled":
      return settledLine(event)
    case "job_delivered":
      return deliveredLine(event)
    case "job_wait":
      return waitLine(event)
    case "job_pending":
    case "job_hold":
      // Idle-host signals (wake a run, show a held count). A headless run
      // has no idle moment and no Esc hold, so they carry no progress here.
      return ""
    default: {
      const _exhaustive: never = event
      return _exhaustive
    }
  }
}

/** `exit 1, 1m33s` for a settled job (the exit code only when the job has one). */
function jobFacts(job: { exitCode?: number; durationMs: number }): string {
  const exit = job.exitCode === undefined ? "" : `exit ${job.exitCode}, `
  return `${exit}${formatDuration(job.durationMs)}`
}

/** One `human` progress line for a `job_settled` event. */
function settledLine(event: JobSettledEvent): string {
  const title = event.title.replace(/\s+/gu, " ").trim()
  return `· job ${event.jobId} ${event.status}: ${title} (${jobFacts(event)})`
}

/** One `human` progress line for a `job_wait` event (a headless run waits for jobs). */
function waitLine(event: JobWaitEvent): string {
  const ids = event.running.join(", ")
  return `· waiting for ${ids} (${formatDuration(event.waitedMs)}). Ctrl+C ends the wait.`
}

/** One `human` progress line for a `job_delivered` event. */
function deliveredLine(event: JobDeliveredEvent): string {
  const items = event.items.map((i) => `${i.jobId} ${i.status}${i.fitted ? " (cut)" : ""}`)
  return `· job results to the model: ${items.join(", ")}`
}

/** One `human` progress line for a `status` event (a wait inside the run). */
function renderStatusLine(event: StatusEvent): string {
  const cause = event.cause ? ` (${event.cause})` : ""
  switch (event.phase) {
    case "sending":
      return "· sending…"
    case "receiving":
      return "· receiving…"
    case "running_tool":
      return `· running ${event.toolName ?? "tool"}…`
    case "retrying": {
      const secs = ((event.nextDelayMs ?? 0) / 1000).toFixed(1)
      return `· retrying, attempt ${event.attempt ?? "?"} in ${secs}s${cause}`
    }
    case "waiting_for_quota":
      return `· waiting for quota reset${cause}`
    case "waiting_for_host":
      return `· paused, waiting for host${cause}`
    default: {
      const _exhaustive: never = event.phase
      return _exhaustive
    }
  }
}

/**
 * Route one event to the correct renderer for the active mode. `json` →
 * {@link renderJsonEvent}; `human` → {@link renderHumanProgressLine}. The
 * single dispatch a host loop needs.
 */
export function renderEvent(event: AgentEvent, mode: OutputMode): string {
  return mode === "json" ? renderJsonEvent(event) : renderHumanProgressLine(event)
}

// ---------------------------------------------------------------------------
// Background job lines for the text route (`-p`, design 11.3)
// ---------------------------------------------------------------------------

/** The least gap between two `job_wait` lines on stderr (core sends one every 60 s). */
export const JOB_WAIT_LINE_EVERY_MS = 10 * 60_000

/**
 * Build the `onEvent` hook of the text route (`-p`, no `--output-format`).
 * It writes a plain stderr line for each background job event and nothing
 * for any other event, so a run with no job provider writes no byte more
 * than before. Stdout is never touched: the answer stays clean.
 *
 * - `tool_call_promoted`, `job_settled`, `job_delivered`: one line each.
 * - `job_wait`: a line when the wait starts, then one per
 *   {@link JOB_WAIT_LINE_EVERY_MS} of waiting (a new wait starts again).
 * - `job_pending`, `job_hold`: no line. They are idle-host signals.
 *
 * `write` gets one line with no trailing newline.
 */
export function backgroundLineWriter(write: (line: string) => void): (event: AgentEvent) => void {
  /** `waitedMs` of the last `job_wait` line written, or undefined before the first. */
  let lastLine: number | undefined
  /** `waitedMs` of the last `job_wait` event seen. It goes back when a new wait starts. */
  let lastSeen = 0
  return (event) => {
    switch (event.type) {
      case "tool_call_promoted":
      case "job_settled":
      case "job_delivered":
        write(renderHumanProgressLine(event))
        return
      case "job_wait": {
        const waited = event.waitedMs
        const newWait = waited < lastSeen
        lastSeen = waited
        const due = lastLine === undefined || newWait || waited - lastLine >= JOB_WAIT_LINE_EVERY_MS
        if (!due) return
        lastLine = waited
        write(renderHumanProgressLine(event))
        return
      }
      default:
        return
    }
  }
}
