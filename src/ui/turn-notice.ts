/**
 * TUI rendering for {@link TurnNotice} values: out-of-band conditions the
 * agent loop surfaces (provider refusal / content filter, output-budget
 * events).
 *
 * The agent core detects each condition and emits the semantic value as a
 * `notice` event; THIS module
 * decides what each looks like in the terminal. Keeping the ANSI here
 * (and out of `src/agent.ts`) preserves the core/presentation split:
 * headless hosts and `--json` mode never pay for or depend on terminal
 * styling.
 *
 * @module host/ui/turn-notice
 */

import type { TurnNotice } from "@minimal-agent/core/sdk/turn-notice"

import {
  compactionNoticeText,
  replyEndText,
  targetChangeText,
  turnNoticePlainText,
} from "../startup/turn-notice-text.ts"

import { c } from "./style/ansi.ts"

/**
 * Render a turn notice as one or more transcript lines. The severity the
 * core attached picks the treatment: `error` → red pill banner, `warn` →
 * yellow bang line, `info` → dim marker. The exhaustive `switch` makes a
 * newly-added notice kind a compile error until it has a rendering.
 *
 * Returned as a single string suitable for the hosts' `onTranscriptLine`
 * writers (which handle the text→transcript boundary + newline
 * bookkeeping).
 */
export function renderTurnNotice(notice: TurnNotice): string {
  switch (notice.kind) {
    case "refusal":
    case "content_filter": {
      const label = notice.kind === "refusal" ? "REFUSAL" : "CONTENT FILTER"
      const category = notice.category ? ` (${notice.category})` : ""
      const message = notice.message ? ` — ${notice.message}` : ""
      return (
        `\n  ${c.redPill(`◼ ${label}`)} ${c.red(
          `The provider's safety layer ended the response${category}${message}`,
        )}` +
        `\n  ${c.dim("The reply above (if any) is incomplete. Rephrasing the request usually gets past a false positive.")}`
      )
    }
    case "output_budget_reduced":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Shared context reduced the output limit from ${notice.modelMax} to ${notice.maxTokens} tokens.`,
      )}`
    case "max_tokens_tool_rejected": {
      const limit = notice.maxTokens === undefined ? "" : ` (${notice.maxTokens} tokens)`
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Response hit the output limit${limit}. Tool input may be truncated. No tools ran.`,
      )}`
    }
    case "max_tokens_salvaged":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        "Response hit the max_tokens ceiling mid tool-call — salvaged the in-flight call and continuing",
      )}`
    case "max_tokens_continuing":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Response hit the max_tokens ceiling — auto-continuing (${notice.attempt}/${notice.cap})`,
      )}`
    case "max_tokens_capped":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Response hit the max_tokens ceiling ${notice.cap} times in a row — stopping. Consider narrowing the request or raising max_tokens.`,
      )}`
    case "stream_interrupted_salvaged": {
      const n = notice.completedToolCalls
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Provider closed the stream without a terminal event after ${n} complete tool call${n === 1 ? "" : "s"} — salvaged closed tools and continuing (will not replay the interrupted request)`,
      )}`
    }
    case "stream_interrupted_continuing":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Provider closed the stream without a terminal event mid-output — auto-continuing from local state (${notice.attempt}/${notice.cap})`,
      )}`
    case "stream_interrupted_capped":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Provider closed the stream without a terminal event ${notice.cap} times in a row mid-output — stopping. Partial output above is preserved.`,
      )}`
    case "tool_calls_not_run_continuing":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `The server refused the tool calls of this reply (${notice.reason}). No tool ran. Continuing automatically (${notice.attempt}/${notice.cap}).`,
      )}`
    case "tool_calls_not_run_stopped": {
      const again = notice.attempts > 0 ? " again" : ""
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `The server refused the tool calls of this reply${again} (${notice.reason}). No tool ran, and the agent stopped. The work is possibly not complete. Send a message to continue.`,
      )}`
    }
    case "ask_denied":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `No host can answer "${notice.title}" (${notice.code}) in this run — denied the ask and sent the request unchanged`,
      )}`
    case "model_adopted": {
      // A target switch: name each value that changed (the model can be the same).
      const changed = targetChangeText(notice)
      if (changed) return `\n  ${c.dim("›")} ${c.dim(`Changed ${changed}`)}`
      const effort = notice.effortReset ? ` (effort reset from "${notice.effortFrom}")` : ""
      return `\n  ${c.dim("›")} ${c.dim(
        `Adopted model "${notice.to}" (was "${notice.from}")${effort}`,
      )}`
    }
    case "model_adopt_failed":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Could not adopt model "${notice.requested}" (${notice.reason}) — kept "${notice.model}"`,
      )}`
    case "stop_hook_capped":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `A turn.willStop hook blocked the stop more than ${notice.cap} times in a row. Ended the turn.`,
      )}`
    case "media_stripped":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `Model "${notice.model}" rejected media input. Replaced ${notice.count} media block(s) with text and resent the turn.`,
      )}`
    case "reply_empty":
      if (notice.severity === "info") return ""
      return `\n  ${c.boldYellow("!")} ${c.yellow(turnNoticePlainText(notice))}`
    case "reply_incomplete":
    case "stop_reason_unknown":
      return `\n  ${c.boldYellow("!")} ${c.yellow(replyEndText(notice))}`
    case "context_cut_no_summary":
    case "summary_input_cut":
      return `\n  ${c.boldYellow("!")} ${c.yellow(compactionNoticeText(notice))}`
    case "compaction_failed":
      return `\n  ${c.boldYellow("!")} ${c.yellow(
        `${compactionNoticeText(notice)} To make the context smaller now, use /compact tail: it makes no model call and keeps only the last messages.`,
      )}`
    default: {
      const _exhaustive: never = notice
      return _exhaustive
    }
  }
}
