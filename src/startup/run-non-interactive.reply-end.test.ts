/**
 * The end of a one-shot run whose last reply has a stop reason that is not a
 * good end, on the four routes. An incomplete reply exits 1. An unknown stop
 * reason exits 0, with a warning on stderr (text) or a field (the others).
 *
 * The model is the core test provider over a fake network client, as in
 * `run-non-interactive.cut-stream.test.ts`.
 *
 * @module startup/run-non-interactive.reply-end.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { NetworkClient, NetworkResponse } from "@minimal-agent/core/host/network"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import {
  type BuildAgentCoreDeps,
  openAgentCoreSession,
} from "@minimal-agent/core/host-kit/build-agent-core"
import {
  registerTestProvider,
  sseBodyFromEvents,
} from "@minimal-agent/core/testing/provider-fixture"

import { InteractiveSession } from "../interactive-session.ts"
import {
  type RunNonInteractivePromptInput,
  runNonInteractivePrompt,
} from "./run-non-interactive.ts"
import { resetStreamJsonWriterForTests } from "./stream-json-writer.ts"

type Events = Parameters<typeof sseBodyFromEvents>[0]
type Delta = Extract<Events[number], { type: "message_delta" }>
type Route = "text" | "json" | "stream-json" | "open-responses"

const ROUTES = ["text", "json", "stream-json", "open-responses"] as const
const MODEL = "test-model-1"
const PROVIDER = "test-prov"
const AUTH: AuthResult = { type: "provider", auth: { kind: "api-key", key: "test-token" } }
const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
}

function answer(
  stopReason: string | null,
  stopDetails: Delta["stopDetails"] = null,
  text = "the answer",
): Events {
  const usage = { inputTokens: 1, outputTokens: 2 }
  return [
    { type: "message_start", messageId: "m", modelId: MODEL, initialUsage: usage },
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: stopReason as Delta["stopReason"], stopDetails, usage },
    { type: "message_stop" },
  ]
}

/** A reply with text and a tool call that fails (the tool does not exist). */
function toolRound(): Events {
  const usage = { inputTokens: 1, outputTokens: 2 }
  return [
    { type: "message_start", messageId: "m", modelId: MODEL, initialUsage: usage },
    { type: "tool_use_start", index: 0, id: "toolu_1", name: "NoSuchTool" },
    { type: "tool_use_input_delta", index: 0, partialJson: "{}" },
    { type: "tool_use_stop", index: 0 },
    { type: "message_delta", stopReason: "tool_use", usage },
    { type: "message_stop" },
  ]
}

async function runRoute(
  route: Route,
  replies: readonly Events[],
  input: Partial<RunNonInteractivePromptInput> = {},
) {
  let requests = 0
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async () => {
        const events = replies[requests++]
        if (events === undefined) throw new Error(`unexpected request ${requests}`)
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          transport: { id: "fake", protocol: "h2" },
          body: sseBodyFromEvents(events),
        })
      },
    },
  })
  const deps: BuildAgentCoreDeps = {
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    networkClient,
    loader: null,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
    syntheticTextProviders: [{ kinds: ["continue.max_tokens"], text: () => "go on" }],
  }
  const agent = await InteractiveSession.create(deps)
  const saved = { out: process.stdout.write, err: process.stderr.write }
  let stdout = ""
  let stderr = ""
  process.stdout.write = ((c: unknown) => {
    stdout += String(c)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((c: unknown) => {
    stderr += String(c)
    return true
  }) as typeof process.stderr.write
  try {
    await runNonInteractivePrompt({
      agent,
      prompt: "go",
      formatterCmd: undefined,
      showHeader: false,
      wantJsonOutput: false,
      outputFormat: route,
      outputSchema: undefined,
      loader: null,
      cwd: process.cwd(),
      openEventStreamSession: async () => openAgentCoreSession({ ...deps, sessionId: "sid-end" }),
      ...input,
    })
  } finally {
    process.stdout.write = saved.out
    process.stderr.write = saved.err
  }
  return { stdout, stderr, requests, exitCode: process.exitCode }
}

const linesOf = (stdout: string) =>
  stdout
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)

const savedExitCode = process.exitCode

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}

beforeEach(() => {
  resetStreamJsonWriterForTests()
  clearAll()
  registerTestProvider({
    id: PROVIDER,
    models: [{ id: MODEL, capabilities: { structuredOutputs: true } }],
  })
  process.exitCode = 0
})

afterEach(() => {
  process.exitCode = savedExitCode ?? 0
  clearAll()
})

const INCOMPLETE = [
  ["context_window_exceeded", answer("context_window_exceeded"), "context window"],
  ["pause_turn", answer("pause_turn"), "paused"],
  [
    "response_incomplete",
    answer("error", { type: "response_incomplete", message: "new_limit" }),
    "new_limit",
  ],
] as const

for (const route of ROUTES) {
  describe(`reply end: ${route}`, () => {
    for (const [reason, reply, word] of INCOMPLETE) {
      it(`${reason}: exit 1, one stderr line, the reason`, async () => {
        const r = await runRoute(route, [reply])
        expect(r.exitCode).toBe(1)
        expect(r.requests).toBe(1)
        expect(r.stderr).toStartWith("error: ")
        expect(r.stderr.trimEnd().split("\n")).toHaveLength(1)
        expect(r.stderr).toContain(word)
        expect(r.stdout).toContain("the answer")
        if (route === "text") {
          expect(r.stdout).toBe("the answer\n")
          return
        }
        const lines = linesOf(r.stdout)
        if (route === "open-responses") {
          expect(lines.at(-1)).toMatchObject({
            status: "incomplete",
            incomplete_details: { reason },
          })
          return
        }
        expect(lines.at(-1)).toMatchObject({ outcome: "truncated", truncatedReason: reason })
        expect(lines.filter((l) => l.type === "notice")).toMatchObject([
          { notice: { kind: "reply_incomplete", reason } },
        ])
      })
    }

    for (const [reason, reply] of INCOMPLETE) {
      for (const [name, earlier] of [
        ["a tool round", toolRound()],
        ["a continued reply at the output limit", answer("max_tokens", null, "one ")],
      ] as const) {
        it(`${reason} after ${name}: the stop reason is the one of the last reply`, async () => {
          const r = await runRoute(route, [earlier, reply])
          expect([r.exitCode, r.requests]).toEqual([1, 2])
          if (route === "text") return
          const last = linesOf(r.stdout).at(-1)
          if (route === "open-responses") {
            expect(last).toMatchObject({ status: "incomplete", incomplete_details: { reason } })
            return
          }
          const stopReason = reason === "response_incomplete" ? "error" : reason
          expect(last).toMatchObject({ truncatedReason: reason, stopReason })
        })
      }
    }

    for (const stopReason of ["error", "brand_new_reason", null]) {
      it(`${String(stopReason)}: exit 0, completed, with a sign`, async () => {
        const r = await runRoute(route, [answer(stopReason)])
        expect(r.exitCode).toBe(0)
        if (route === "text") {
          expect(r.stdout).toBe("the answer\n")
          expect(r.stderr).toStartWith("warning: ")
          expect(r.stderr.trimEnd().split("\n")).toHaveLength(1)
          if (stopReason !== null) expect(r.stderr).toContain(stopReason)
          return
        }
        expect(r.stderr).toBe("")
        const lines = linesOf(r.stdout)
        if (route === "open-responses") {
          expect(lines.at(-1)).toMatchObject({
            status: "completed",
            metadata: { notice: "stop_reason_unknown" },
          })
          return
        }
        expect(lines.at(-1)).toMatchObject({ outcome: "completed", stopReason })
        expect("truncatedReason" in (lines.at(-1) ?? {})).toBe(false)
        expect(lines.filter((l) => l.type === "notice")).toMatchObject([
          { notice: { kind: "stop_reason_unknown", stopReason } },
        ])
      })
    }

    for (const afterTools of [false, true]) {
      it(`empty reply, afterTools=${afterTools}: exit 0 with one notice`, async () => {
        const empty = answer("end_turn", null, "")
        const r = await runRoute(route, afterTools ? [toolRound(), empty] : [empty])
        expect(r.exitCode).toBe(0)
        if (route === "text") {
          expect(r.stderr).toStartWith("warning: The model ended")
          expect(r.stderr).toContain(afterTools ? "no final answer" : "no answer")
          expect(r.stderr.trimEnd().split("\n")).toHaveLength(1)
          return
        }
        expect(r.stderr).toBe("")
        const lines = linesOf(r.stdout)
        if (route === "open-responses") {
          expect(lines.at(-1)).toMatchObject({
            status: "completed",
            metadata: { notice: "reply_empty" },
          })
          return
        }
        expect(lines.at(-1)).toMatchObject({ outcome: "completed", emptyReply: true, text: "" })
        expect(lines.filter((l) => l.type === "notice")).toMatchObject([
          { notice: { kind: "reply_empty", afterTools, severity: afterTools ? "info" : "warn" } },
        ])
      })
    }

    it("control: end_turn: exit 0, no sign", async () => {
      const r = await runRoute(route, [answer("end_turn")])
      expect([r.exitCode, r.stderr]).toEqual([0, ""])
      expect(r.stdout).not.toContain("notice")
    })

    if (route === "json" || route === "stream-json") {
      it("does not mark a valid schema retry as empty", async () => {
        const replies = [answer("end_turn", null, ""), answer("end_turn", null, '{"answer":"ok"}')]
        const r = await runRoute(route, replies, {
          outputSchema: SCHEMA,
          oneShotRunOptions: { schemaRetries: 1 },
        })
        expect([r.exitCode, r.requests]).toEqual([0, 2])
        expect(linesOf(r.stdout).at(-1)).not.toHaveProperty("emptyReply")
      })
    }

    it("an incomplete reply gets no schema check and no schema retry", async () => {
      const r = await runRoute(route, [answer("pause_turn", null, '{"answer":"ok"}')], {
        outputSchema: SCHEMA,
        oneShotRunOptions: { schemaRetries: 2 },
      })
      expect([r.exitCode, r.requests]).toEqual([1, 1])
      if (route === "text") expect(r.stdout).toBe("")
    })

    it("a schema retry: only the stop reason of the last turn gives the sign", async () => {
      const good = answer("end_turn", null, '{"answer":"ok"}')
      const r = await runRoute(route, [answer(null, null, "not json"), good], {
        outputSchema: SCHEMA,
        oneShotRunOptions: { schemaRetries: 1 },
      })
      expect([r.exitCode, r.requests, r.stderr]).toEqual([0, 2, ""])
      if (route === "open-responses") expect(linesOf(r.stdout).at(-1)?.metadata).toEqual({})
    })
  })
}
