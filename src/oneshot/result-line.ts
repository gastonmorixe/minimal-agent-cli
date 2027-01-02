/**
 * The final `result` line of the `json` and `stream-json` routes
 * (SPEC-ONESHOT R11). Pure: no stdout, no clock, no process.
 *
 * The host feeds every event of the run to {@link accumulateResultEvent},
 * then calls {@link buildResultLine} once, after the last event line. The
 * line is additive: no existing event line changes.
 *
 * Keys in wire order: `type` ("result"), `text`, `output` (only with a
 * schema and a valid answer), `outputError` (only with a schema and a
 * failed check), `usage`, `stopReason`, `outcome`, `truncatedReason` (only
 * when a cut stream or an incomplete reply ended the run), `model`, `provider`, `durationMs`.
 * See {@link ResultLine}.
 *
 * There is no `cost` key. No event and no turn result carries a cost, so
 * the host cannot get one cheaply.
 *
 * @module oneshot/result-line
 */

import { TERMINAL_LESS_TAG } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import type { TurnResult } from "@minimal-agent/core/sdk/agent-core"
import type { AgentEvent, WireStopCause } from "@minimal-agent/core/sdk/events"
import { detectReplyEndNotice } from "@minimal-agent/core/sdk/turn-notice"
import { enforceOutputSchema } from "../print-output.ts"
import { isCompactionNotice } from "../startup/turn-notice-text.ts"

/** Token usage summed over every `turn_completed` event of the run. */
export interface ResultUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  /** Set only when some turn reported it. */
  readonly cacheReadTokens?: number
  /** Set only when some turn reported it (core `cacheCreationTokens`). */
  readonly cacheWriteTokens?: number
}

/** The schema check failed. `message` holds the check diagnostics. */
export interface ResultOutputError {
  readonly message: string
}

/**
 * The core `WireStopCause` reason of a run that a cut model stream or an
 * incomplete reply ended.
 */
export type TruncatedReason = Exclude<
  Extract<WireStopCause, { kind: "truncated" }>["reason"],
  "max_tokens"
>

/** The core notice about the last reply of a turn. */
export type ReplyEndNotice = NonNullable<ReturnType<typeof detectReplyEndNotice>>

/** The fields of a turn result that tell how its last reply ended. */
export type TurnEnd =
  | Partial<Pick<TurnResult, "outcome" | "stopReason" | "stopDetails" | "blocks">>
  | undefined

/**
 * The notice that core gave for the last reply of the turn, else `undefined`.
 * As in core, a reply with a tool call has none: a tool ended the run.
 */
export function replyEndNotice(result: TurnEnd): ReplyEndNotice | undefined {
  if (result?.blocks?.some((b) => b.type === "tool_use")) return undefined
  const notice = detectReplyEndNotice(result?.stopReason ?? null, result?.stopDetails)
  const outcome = notice?.kind === "reply_incomplete" ? "truncated" : "completed"
  return notice && result?.outcome === outcome ? notice : undefined
}

/**
 * The reason when a cut model stream or an incomplete reply ended the turn,
 * else `undefined` (also for a `truncated` turn that hit the `max_tokens` cap).
 */
export function cutStreamReason(result: TurnEnd): TruncatedReason | undefined {
  if (result?.outcome !== "truncated") return undefined
  if (result.stopDetails?.type === TERMINAL_LESS_TAG) return "interrupted_text"
  const notice = replyEndNotice(result)
  return notice?.kind === "reply_incomplete" ? notice.reason : undefined
}

/** The final `result` line body (no stream-json envelope). */
export interface ResultLine {
  readonly type: "result"
  /** The final answer: the last model response, with each piece of a continued answer. */
  readonly text: string
  /** The parsed answer, when a schema is set and the answer is valid. */
  readonly output?: unknown
  /** Set when a schema is set and the check failed. */
  readonly outputError?: ResultOutputError
  readonly usage: ResultUsage
  /** Stop reason of the last reply (`max_tokens` at the output limit), or null. */
  readonly stopReason: string | null
  /** The run outcome (`run_finished`), or `failed` when none was seen. */
  readonly outcome: string
  readonly emptyReply?: true
  /**
   * Set only when a cut model stream or an incomplete reply ended the run
   * (outcome `truncated`, exit 1): `text` is incomplete. Completed tool calls and file changes
   * remain. Not set for the `max_tokens` cap or a SIGTERM wrap-up.
   */
  readonly truncatedReason?: TruncatedReason
  readonly model: string | null
  readonly provider: string | null
  readonly durationMs: number
}

/** What the host collects from the events of a run. */
export interface ResultAccumulator {
  /** The text items of the current (last) answer. */
  texts: string[]
  /** The text items of the last model response only (see {@link checkFinalAnswer}). */
  lastReply: string[]
  /** The next round continues the current answer (see {@link continuationOf}). */
  continued: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number | undefined
  cacheWriteTokens: number | undefined
  /** Of the last `turn_completed`. The host sets it after a cut and at the output limit: they send none. */
  stopReason: string | null
  outcome: string | undefined
  /** Set by the host from the turn result: no event has the cut of the stream. */
  truncatedReason: TruncatedReason | undefined
  /** Set by the host from the turn result: the notice about the last reply. */
  endNotice?: ReplyEndNotice | undefined
  emptyReply?: boolean
  /** The kinds of the compaction notices of the run, each one time. */
  compactionNotices?: string[]
  /** What the compaction summaries of the run do not have, added up. */
  summaryCut?: { omittedMessages: number; missingChars: number }
}

/** A new, empty {@link ResultAccumulator}. */
export function createResultAccumulator(): ResultAccumulator {
  return {
    texts: [],
    lastReply: [],
    continued: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: undefined,
    cacheWriteTokens: undefined,
    stopReason: null,
    outcome: undefined,
    truncatedReason: undefined,
  }
}

/** Add an optional counter to an optional sum. Unset stays unset. */
function addOptional(sum: number | undefined, value: number | undefined): number | undefined {
  if (value === undefined) return sum
  return (sum ?? 0) + value
}

/**
 * What the next round is, after the output limit or a cut stream ended a
 * reply. `undefined`: the event is not the notice for that.
 *
 * - `"piece"`: the text of the reply stays in the history, and the next reply
 *   continues it. The two are pieces of one answer.
 * - `"new"`: the reply ended inside a tool call, which core dropped. Its text
 *   came before a tool call, so the next reply is a new one. An older core does
 *   not report this case: it gives `"piece"`.
 *
 * A retry sends no such notice, and core sends no `item_completed` for the text
 * that it drops.
 */
export function continuationOf(event: AgentEvent): "piece" | "new" | undefined {
  if (event.type !== "notice") return undefined
  const { notice } = event
  switch (notice.kind) {
    case "max_tokens_continuing":
    case "stream_interrupted_continuing":
      return notice.droppedToolCall ? "new" : "piece"
    default:
      return undefined
  }
}

/**
 * Fold one event into `acc`. A `turn_started` starts a new model response,
 * so the text of an earlier response (for example the text before a tool
 * call) is dropped, unless the new response continues it. Other kinds are
 * ignored.
 */
export function accumulateResultEvent(acc: ResultAccumulator, event: AgentEvent): void {
  switch (event.type) {
    case "turn_started":
      if (!acc.continued) acc.texts = []
      acc.lastReply = []
      acc.continued = false
      break
    case "item_completed":
      if (event.itemType === "text" && typeof event.text === "string") {
        acc.texts.push(event.text)
        acc.lastReply.push(event.text)
      }
      break
    case "turn_completed":
      acc.inputTokens += event.usage.inputTokens
      acc.outputTokens += event.usage.outputTokens
      acc.cacheReadTokens = addOptional(acc.cacheReadTokens, event.usage.cacheReadTokens)
      acc.cacheWriteTokens = addOptional(acc.cacheWriteTokens, event.usage.cacheCreationTokens)
      acc.stopReason = event.stopReason
      break
    case "run_finished":
      acc.outcome = event.outcome
      break
    case "notice": {
      const { notice } = event
      if (notice.kind === "reply_empty") acc.emptyReply = true
      if (continuationOf(event) === "piece") acc.continued = true
      if (!isCompactionNotice(notice)) break
      acc.compactionNotices = [...new Set([...(acc.compactionNotices ?? []), notice.kind])]
      if (notice.kind !== "summary_input_cut") break
      acc.summaryCut = {
        omittedMessages: (acc.summaryCut?.omittedMessages ?? 0) + notice.omittedMessages,
        missingChars: (acc.summaryCut?.missingChars ?? 0) + notice.missingChars,
      }
      break
    }
    default:
      break
  }
}

/** The final assistant text collected so far. */
export function resultText(acc: ResultAccumulator): string {
  return acc.texts.join("")
}

/** The schema part of the line: `output` when valid, else `outputError`. */
export type SchemaOutcome =
  | { readonly ok: true; readonly output: unknown; readonly diagnostics: readonly string[] }
  | {
      readonly ok: false
      readonly outputError: ResultOutputError
      readonly diagnostics: string[]
      /** The plugin-style reason, for a `--schema-retries` corrective prompt. */
      readonly reason: string
    }

/**
 * Check `text` against `schema` with the same rule as the text route
 * ({@link enforceOutputSchema}). `diagnostics` are the stderr lines.
 */
export function checkResultOutput(text: string, schema: object): SchemaOutcome {
  const enforcement = enforceOutputSchema(text, schema)
  if (!enforcement.ok) {
    const [head, ...errors] = enforcement.diagnostics
    const message = errors.length > 0 ? `${head}: ${errors.join("; ")}` : (head ?? "")
    return {
      ok: false,
      outputError: { message },
      diagnostics: enforcement.diagnostics,
      reason: enforcement.reason ?? message,
    }
  }
  return { ok: true, output: JSON.parse(text) as unknown, diagnostics: [] }
}

/**
 * Check the final answer in `acc` against `schema`. A model can start its JSON
 * again after a cut, and not continue it. So when the joined text of a
 * continued answer fails, the last reply alone gets a check. If it passes, it
 * becomes the answer in `acc`, so the text and the parsed output of each route
 * agree. If the two fail, the error is about the joined text.
 */
export function checkFinalAnswer(acc: ResultAccumulator, schema: object): SchemaOutcome {
  const joined = checkResultOutput(resultText(acc), schema)
  if (joined.ok || acc.lastReply.length === acc.texts.length) return joined
  const last = checkResultOutput(acc.lastReply.join(""), schema)
  if (!last.ok) return joined
  acc.texts = [...acc.lastReply]
  return last
}

/** Inputs of {@link buildResultLine} that do not come from the events. */
export interface ResultLineContext {
  readonly model?: string | null
  readonly provider?: string | null
  readonly durationMs: number
  /** The schema check, when a schema is set and it ran. */
  readonly schema?: SchemaOutcome
}

/** Build the final `result` line body from `acc` and `ctx`. */
export function buildResultLine(acc: ResultAccumulator, ctx: ResultLineContext): ResultLine {
  const usage: ResultUsage = {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    ...(acc.cacheReadTokens !== undefined ? { cacheReadTokens: acc.cacheReadTokens } : {}),
    ...(acc.cacheWriteTokens !== undefined ? { cacheWriteTokens: acc.cacheWriteTokens } : {}),
  }
  const schema = ctx.schema
  return {
    type: "result",
    text: resultText(acc),
    ...(schema?.ok === true ? { output: schema.output } : {}),
    ...(schema?.ok === false ? { outputError: schema.outputError } : {}),
    usage,
    stopReason: acc.stopReason,
    outcome: acc.outcome ?? "failed",
    ...(acc.emptyReply ? { emptyReply: true as const } : {}),
    ...(acc.truncatedReason !== undefined ? { truncatedReason: acc.truncatedReason } : {}),
    model: ctx.model ?? null,
    provider: ctx.provider ?? null,
    durationMs: Math.max(0, Math.round(ctx.durationMs)),
  }
}
