/**
 * Test-only provider plugin for the terminal status e2e tests
 * (`e2e/terminal-status.e2e.test.ts`, `e2e/terminal-plugins-pair.e2e.test.ts`).
 * It ships with the CLI tests and uses no network.
 *
 * The last `case:<name>[:<ms>]` in the prompts of the user selects the round:
 *
 * - `say`: a short text.
 * - `think:<ms>`: no byte for a third of the time, then an open thinking block
 *   with no content for the rest, then a text.
 * - `tool:<ms>`: a `Bash` call that sleeps, then a text.
 * - `cd:<ms>`: a `Bash` call that changes to {@link STATUS_FIXTURE_DIR}, then no
 *   byte for this time, then a text.
 * - `loop`: a call of a tool that does not exist, again and again.
 * - `retry`: the first try fails with an error that permits a retry.
 * - `fatal`: an error that permits no retry.
 * - `limit`: each reply stops at the output limit.
 * - `refusal`: the provider refuses.
 * - `hang`: no byte until the user stops the turn.
 * - `crash:<ms>`: an uncaught error in the process after this time.
 * - `ask`: a question to the user before the request, then a text.
 *
 * A request with an output format is the title call. It gets
 * {@link STATUS_FIXTURE_TITLE}.
 *
 * Each request appends one JSON line to `STATUS_FIXTURE_LOG`:
 * `{ "round": "title" | <case>, "prompt": <last text of the user>, "at": <ms> }`.
 *
 * @module e2e/fixtures/ma-llm-status-fixture-plugin
 */

import { appendFileSync } from "node:fs"

import type {
  CanonicalEvent,
  StopReason,
} from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"

/** The provider id. It is also the credential slug in the auth store. */
export const STATUS_FIXTURE_PROVIDER = "status-fixture"
/** The one model id of the provider. */
export const STATUS_FIXTURE_MODEL = "status-fixture-model"
/** The title that the fake title call gives. */
export const STATUS_FIXTURE_TITLE = "Fix the login page"
/** The title of the question of `ask`. */
export const STATUS_FIXTURE_QUESTION = "Which branch must I use?"
/** The text of each normal reply. */
export const STATUS_FIXTURE_REPLY = "REPLY-COMPLETE"

/** The folder in the project that `cd` changes to. */
export const STATUS_FIXTURE_DIR = "other"

const USAGE = { inputTokens: 1, outputTokens: 1 }

interface Round {
  readonly name: string
  readonly ms: number
}

/** The last script word of the user, and the last text of the user. */
function readRound(req: CanonicalRequest): Round & { prompt: string } {
  const texts = req.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content)
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
  const found = [...texts.join("\n").matchAll(/case:([a-z]+)(?::([0-9]+))?/g)].at(-1)
  return { name: found?.[1] ?? "say", ms: Number(found?.[2] ?? 0), prompt: texts.at(-1) ?? "" }
}

/** True if the request carries the result of the tool call of this round. */
function hasToolResult(req: CanonicalRequest): boolean {
  return req.messages.at(-1)?.content.some((block) => block.type === "tool_result") === true
}

/** Wait, and stop early with an error when the turn is stopped. */
function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer)
      reject(new DOMException("The turn was stopped", "AbortError"))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop)
      resolve()
    }, ms)
    if (signal?.aborted) stop()
    else signal?.addEventListener("abort", stop, { once: true })
  })
}

function start(name: string): CanonicalEvent {
  return {
    type: "message_start",
    messageId: `msg_${name}`,
    modelId: STATUS_FIXTURE_MODEL,
    initialUsage: USAGE,
  }
}

function end(stopReason: StopReason): CanonicalEvent[] {
  return [{ type: "message_delta", stopReason, usage: USAGE }, { type: "message_stop" }]
}

function text(index: number, value: string): CanonicalEvent[] {
  return [
    { type: "text_start", index },
    { type: "text_delta", index, text: value },
    { type: "text_stop", index, finalText: value },
  ]
}

let failures = 0
let calls = 0

async function* play(
  { name, ms }: Round,
  req: CanonicalRequest,
  signal: AbortSignal | undefined,
): AsyncIterable<CanonicalEvent> {
  switch (name) {
    case "think":
      await wait(ms / 3, signal)
      yield start(name)
      yield { type: "thinking_start", index: 0 }
      await wait((ms * 2) / 3, signal)
      yield { type: "thinking_stop", index: 0 }
      yield* text(1, STATUS_FIXTURE_REPLY)
      yield* end("end_turn")
      return
    case "cd":
    case "tool": {
      if (hasToolResult(req)) {
        if (name === "cd") await wait(ms, signal)
        break
      }
      const command = name === "cd" ? `cd ${STATUS_FIXTURE_DIR}` : `sleep ${ms / 1000}`
      const input = { command }
      yield start(name)
      yield { type: "tool_use_start", index: 0, id: "toolu_status", name: "Bash" }
      yield { type: "tool_use_input_delta", index: 0, partialJson: JSON.stringify(input) }
      yield { type: "tool_use_stop", index: 0, input }
      yield* end("tool_use")
      return
    }
    case "loop":
      yield start(name)
      yield { type: "tool_use_start", index: 0, id: `toolu_${++calls}`, name: "NoSuchTool" }
      yield { type: "tool_use_input_delta", index: 0, partialJson: "{}" }
      yield { type: "tool_use_stop", index: 0, input: {} }
      yield* end("tool_use")
      return
    case "retry":
      if (failures++ === 0) {
        throw new ProviderError("fixture: try again", STATUS_FIXTURE_PROVIDER, {
          status: 503,
          retryable: true,
        })
      }
      break
    case "fatal":
      throw new ProviderError("fixture: no retry", STATUS_FIXTURE_PROVIDER, {
        status: 400,
        retryable: false,
      })
    case "limit":
    case "refusal":
      yield start(name)
      yield* text(0, "A part of the reply")
      yield* end(name === "limit" ? "max_tokens" : "refusal")
      return
    case "crash":
      setTimeout(() => {
        throw new Error("fixture: crash")
      }, ms)
      await wait(60_000, signal)
      return
    case "hang":
      await wait(600_000, signal)
      return
  }
  yield start(name)
  yield* text(0, STATUS_FIXTURE_REPLY)
  yield* end("end_turn")
}

/** The two host methods for a question. The plugin contract does not name them. */
interface AsksTheUser {
  preflight(req: CanonicalRequest): {
    code: string
    title: string
    detail: string
    options: { id: string; label: string; isDefault?: boolean }[]
  }[]
  applyResolution(req: CanonicalRequest): { kind: "modify-request"; request: CanonicalRequest }
}

const adapter: ProviderAdapterView & AsksTheUser = {
  id: STATUS_FIXTURE_PROVIDER,
  displayName: "Terminal Status Fixture",
  surfaces: [STATUS_FIXTURE_PROVIDER],
  validate: () => ({ ok: true, errors: [] }),
  recommendUtilityModel: () => ({ modelId: STATUS_FIXTURE_MODEL, structured: "json_schema" }),
  preflight: (req) =>
    readRound(req).name === "ask"
      ? [
          {
            code: "fixture-question",
            title: STATUS_FIXTURE_QUESTION,
            detail: "The test answers this question.",
            options: [
              { id: "main", label: "main", isDefault: true },
              { id: "other", label: "other" },
            ],
          },
        ]
      : [],
  applyResolution: (req) => ({ kind: "modify-request", request: req }),
  async *run(req, _model, ctx): AsyncIterable<CanonicalEvent> {
    const round = req.outputFormat ? { name: "title", ms: 0, prompt: "" } : readRound(req)
    const line = JSON.stringify({ round: round.name, prompt: round.prompt, at: Date.now() })
    appendFileSync(process.env.STATUS_FIXTURE_LOG ?? "", `${line}\n`)
    if (round.name === "title") {
      yield start(round.name)
      yield* text(0, JSON.stringify({ title: STATUS_FIXTURE_TITLE }))
      yield* end("end_turn")
      return
    }
    yield* play(round, req, ctx.turnSignal ?? req.signal)
  },
}

/** Register the model and the adapter. */
function register(ctx?: ProviderSetupContext): void {
  if (!ctx?.providers) return
  const caps = defaultCapabilities()
  ctx.models.register({
    id: STATUS_FIXTURE_MODEL,
    providerId: STATUS_FIXTURE_PROVIDER,
    surfaceId: STATUS_FIXTURE_PROVIDER,
    displayName: "Terminal Status Fixture",
    capabilities: { ...caps, structuredOutputs: true, tools: { ...caps.tools, userDefined: true } },
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
  ctx.providers.register(adapter)
}

/** The provider plugin that `provider.json` names. */
export const statusFixtureProviderPlugin: ProviderPlugin = {
  id: STATUS_FIXTURE_PROVIDER,
  displayName: "Terminal Status Fixture",
  shortCode: "sf",
  register,
  apiKeyAuth: {
    serviceId: STATUS_FIXTURE_PROVIDER,
    displayName: "Terminal Status Fixture Key",
    buildCredential: (apiKey: string) => ({
      serviceId: STATUS_FIXTURE_PROVIDER,
      displayName: "Terminal Status Fixture Key",
      secrets: { tokenType: "api-key", apiKey },
    }),
    readApiKey: (secrets) => (typeof secrets.apiKey === "string" ? secrets.apiKey : null),
  },
}
