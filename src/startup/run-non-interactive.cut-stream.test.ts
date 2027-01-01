/**
 * The end of a one-shot run whose model stream was cut, on all four routes
 * (text, json, stream-json, open-responses).
 *
 * The model is the core test provider over a fake network client. A cut is
 * the canonical `stream_error` that the OpenAI adapter gives when the body
 * ends with no terminal event, so the real stream assembler and the real
 * agent loop make the outcome.
 *
 * No test here gives an `exit` hook, and `guard-process-exit.ts` makes a real
 * `process.exit` throw. So a run that resolves returned to its caller
 * (`main()`), and `process.exitCode` is the exit code of the process.
 *
 * @module startup/run-non-interactive.cut-stream.test
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Session } from "@minimal-agent/core"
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
import { ENV_WRAP_UP_TOOLS, SIGTERM_EXIT_CODE } from "./headless-wrap-up.ts"
import {
  type RunNonInteractivePromptInput,
  runNonInteractivePrompt,
} from "./run-non-interactive.ts"
import { resetStreamJsonWriterForTests } from "./stream-json-writer.ts"

type Events = Parameters<typeof sseBodyFromEvents>[0]
type Route = "text" | "json" | "stream-json" | "open-responses"

const EVENT_ROUTES = ["json", "stream-json", "open-responses"] as const
const ROUTES = ["text", ...EVENT_ROUTES] as const

const MODEL = "test-model-1"
const PROVIDER = "test-prov"
const AUTH: AuthResult = { type: "provider", auth: { kind: "api-key", key: "test-token" } }
const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
}
const CUT_LINE =
  "error: the model stream was cut and the run could not continue. The answer is incomplete. Completed tool calls and file changes remain.\n"

const START: Events = [
  {
    type: "message_start",
    messageId: "msg_1",
    modelId: MODEL,
    initialUsage: { inputTokens: 1, outputTokens: 0 },
  },
]

function textBlock(text: string): Events {
  return [
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
  ]
}

function stop(stopReason: "end_turn" | "tool_use" | "max_tokens"): Events {
  return [
    { type: "message_delta", stopReason, usage: { inputTokens: 1, outputTokens: 2 } },
    { type: "message_stop" },
  ]
}

/** A reply with text whose stream closes with no terminal event. */
function cut(text: string): Events {
  return [
    ...START,
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    {
      type: "stream_error",
      retryable: true,
      category: "api",
      upstreamType: "stream_closed_without_terminal",
    },
  ]
}

const done = (text: string): Events => [...START, ...textBlock(text), ...stop("end_turn")]
const capped = (text: string): Events => [...START, ...textBlock(text), ...stop("max_tokens")]

function writeCall(path: string, content: string): Events {
  return [
    ...START,
    { type: "tool_use_start", index: 0, id: "toolu_1", name: "Write" },
    {
      type: "tool_use_input_delta",
      index: 0,
      partialJson: JSON.stringify({ file_path: path, content }),
    },
    { type: "tool_use_stop", index: 0 },
    ...stop("tool_use"),
  ]
}

interface RunOptions {
  /** The replies in order. One request more than this list fails the test. */
  readonly replies: readonly Events[]
  readonly input?: Partial<RunNonInteractivePromptInput>
  /** Core has no continue text, so it cannot continue after the first cut. */
  readonly noContinueText?: boolean
  /** Runs before reply `index` (from 0) is sent. */
  readonly onRequest?: (index: number, signal: AbortSignal | undefined) => Promise<void> | void
  /** Gets the session of the route (for an abort). */
  readonly onSession?: (session: Session) => void
}

interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly requests: number
  readonly exitCode: number | string | null | undefined
  readonly error: unknown
}

async function runRoute(route: Route, opts: RunOptions): Promise<RunResult> {
  let requests = 0
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async (req) => {
        const index = requests++
        await opts.onRequest?.(index, req.signal)
        const events = opts.replies[index]
        if (events === undefined) throw new Error(`unexpected request ${index + 1}`)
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
    syntheticTextProviders: opts.noContinueText
      ? []
      : [
          {
            kinds: ["continue.stream_interrupted", "continue.max_tokens"],
            text: () => "go on",
          },
        ],
  }
  const agent = await InteractiveSession.create(deps)
  if (route === "text") opts.onSession?.((agent as unknown as { session: Session }).session)

  const saved = { out: process.stdout.write, err: process.stderr.write }
  let stdout = ""
  let stderr = ""
  let error: unknown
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
      openEventStreamSession: async () => {
        const session = await openAgentCoreSession({ ...deps, sessionId: "sid-cut" })
        opts.onSession?.(session)
        return session
      },
      ...opts.input,
    })
  } catch (err) {
    error = err
  } finally {
    process.stdout.write = saved.out
    process.stderr.write = saved.err
  }
  return { stdout, stderr, requests, exitCode: process.exitCode, error }
}

/** The last JSON line of stdout: the `result` line, or the OR response. */
function lastLine(r: RunResult): Record<string, unknown> {
  return JSON.parse(r.stdout.trimEnd().split("\n").at(-1) as string) as Record<string, unknown>
}

/** The checks that each cut run must pass, on each route. */
function expectCut(route: Route, r: RunResult): void {
  // Resolved with no `process.exit`: the route returned to main().
  expect(r.error).toBeUndefined()
  expect(exitSpy).not.toHaveBeenCalled()
  expect(r.exitCode).toBe(1)
  expect(r.stderr).toBe(CUT_LINE)
  if (route === "text") return
  const last = lastLine(r)
  if (route === "open-responses") {
    expect(last.status).toBe("incomplete")
    expect(last.incomplete_details).toEqual({ reason: "stream_interrupted" })
    expect(last.metadata).toEqual({})
    return
  }
  expect(last).toMatchObject({
    type: "result",
    outcome: "truncated",
    truncatedReason: "interrupted_text",
  })
  expect("output" in last).toBe(false)
  expect("outputError" in last).toBe(false)
  // The field is on the result line only.
  expect(r.stdout.split("truncatedReason").length).toBe(2)
}

let exitSpy: ReturnType<typeof spyOn<typeof process, "exit">>
const savedExitCode = process.exitCode

beforeEach(() => {
  resetStreamJsonWriterForTests()
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  registerTestProvider({
    id: PROVIDER,
    models: [{ id: MODEL, capabilities: { structuredOutputs: true } }],
  })
  exitSpy = spyOn(process, "exit")
  process.exitCode = 0
})

afterEach(() => {
  exitSpy.mockRestore()
  process.exitCode = savedExitCode ?? 0
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
})

for (const route of ROUTES) {
  describe(`cut stream: ${route}`, () => {
    it("two cuts: exit 1, one stderr line, the reason, the partial text stays", async () => {
      const r = await runRoute(route, { replies: [cut("part one "), cut("part two")] })
      expectCut(route, r)
      expect(r.requests).toBe(2)
      expect(r.stdout).toContain("part one ")
      expect(r.stdout).toContain("part two")
    })

    it("one cut and no continue text: exit 1, the same line and reason", async () => {
      const r = await runRoute(route, { replies: [cut("part one")], noContinueText: true })
      expectCut(route, r)
      expect(r.requests).toBe(1)
    })

    it("control: the max_tokens cap keeps exit 0, with its reason", async () => {
      const r = await runRoute(route, { replies: Array.from({ length: 6 }, () => capped("x")) })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(6)
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toBe("")
      expect(r.stdout).not.toContain("truncatedReason")
      if (route === "open-responses") {
        expect(lastLine(r).incomplete_details).toEqual({ reason: "max_output_tokens" })
      } else if (route !== "text") {
        expect(lastLine(r)).toMatchObject({ outcome: "truncated", stopReason: "max_tokens" })
      }
    })

    it("control: one cut, then a good end: exit 0, completed, no field", async () => {
      const r = await runRoute(route, { replies: [cut("part one "), done("the end")] })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(2)
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toBe("")
      expect(r.stdout).toContain("the end")
      expect(r.stdout).not.toContain("truncatedReason")
      if (route === "open-responses") expect(lastLine(r).status).toBe("completed")
      else if (route !== "text") expect(lastLine(r).outcome).toBe("completed")
    })

    it("a cut with a schema: no schema check and no schema retry", async () => {
      const r = await runRoute(route, {
        replies: [cut("part one "), cut("part two"), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 2 } },
      })
      expectCut(route, r)
      expect(r.requests).toBe(2)
      // The text route never prints an answer that it did not check.
      if (route === "text") expect(r.stdout).toBe("")
    })

    it("a cut whose partial text matches the schema is still a failure", async () => {
      const r = await runRoute(route, {
        replies: [cut('{"answer":"ok"}')],
        noContinueText: true,
        input: { outputSchema: SCHEMA },
      })
      expectCut(route, r)
      if (route === "text") expect(r.stdout).toBe("")
    })

    it("a schema retry that is cut: the last turn decides, no more retries", async () => {
      const r = await runRoute(route, {
        replies: [done("not json"), cut("part one "), cut("part two"), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 2 } },
      })
      expectCut(route, r)
      expect(r.requests).toBe(3)
    })

    it("a file that a tool wrote before two cuts stays, and the line says so", async () => {
      const dir = mkdtempSync(join(tmpdir(), "ma-cli-cut-stream-"))
      const path = join(dir, "note.txt")
      try {
        const r = await runRoute(route, {
          replies: [writeCall(path, "edited"), cut("part one "), cut("part two")],
        })
        expectCut(route, r)
        expect(r.requests).toBe(3)
        expect(readFileSync(path, "utf8")).toBe("edited")
        expect(r.stderr).toContain("Completed tool calls and file changes remain.")
        expect(r.stderr).not.toMatch(/nothing|no tool|no change/i)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it("control: an abort during the second cut stays an abort", async () => {
      let session: Session | undefined
      const r = await runRoute(route, {
        replies: [cut("part one "), cut("part two")],
        onSession: (s) => {
          session = s
        },
        onRequest: (index) => {
          if (index === 1) session?.abort()
        },
      })
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toBe("")
      expect(r.stdout).not.toContain("truncatedReason")
      if (route === "text") {
        expect((r.error as Error).name).toBe("AbortError")
        return
      }
      expect(r.error).toBeUndefined()
      if (route === "open-responses") expect(lastLine(r).status).toBe("failed")
      else expect(lastLine(r).outcome).toBe("aborted")
    })
  })
}

for (const route of EVENT_ROUTES) {
  describe(`the stop reason after a tool round: ${route}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "ma-cli-stop-reason-"))
    const tool = writeCall(join(dir, "note.txt"), "x")
    afterAll(() => rmSync(dir, { recursive: true, force: true }))

    /** The stop reason that the route shows (open-responses: the incomplete reason). */
    const shown = (r: RunResult): unknown => {
      const last = lastLine(r)
      if (route !== "open-responses") return last.stopReason
      return (last.incomplete_details as { reason: string } | null)?.reason ?? null
    }

    for (const noContinueText of [false, true]) {
      it(`the output limit (no continue text: ${noContinueText}): exit 0, max_tokens`, async () => {
        const limit = Array.from({ length: noContinueText ? 1 : 6 }, () => capped("x"))
        const r = await runRoute(route, { replies: [tool, ...limit], noContinueText })
        expect(r.error).toBeUndefined()
        expect(r.exitCode).toBe(0)
        expect(r.stderr).toBe("")
        expect(shown(r)).toBe(route === "open-responses" ? "max_output_tokens" : "max_tokens")
      })
    }

    it("a second cut: not the stop reason of the tool round", async () => {
      const r = await runRoute(route, { replies: [tool, cut("part one "), cut("part two")] })
      expectCut(route, r)
      expect(shown(r)).toBe(route === "open-responses" ? "stream_interrupted" : null)
    })

    it("a schema retry whose reply is continued: the last reply alone can be the answer", async () => {
      // The model starts its JSON again in the second piece of the retry.
      const r = await runRoute(route, {
        replies: [done("not json"), capped('{"answer":"lo'), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 1 } },
      })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(3)
      expect(r.exitCode).toBe(0)
      expect(r.stderr).toBe("")
      const last = lastLine(r)
      if (route === "open-responses") {
        expect(last).toMatchObject({ status: "completed", metadata: {} })
        const output = last.output as { content: { text: string }[] }[]
        expect(output[0]?.content[0]?.text).toBe('{"answer":"ok"}')
      } else {
        expect(last).toMatchObject({ text: '{"answer":"ok"}', output: { answer: "ok" } })
        expect("outputError" in last).toBe(false)
      }
    })

    it("a schema retry that completes has its own stop reason", async () => {
      const r = await runRoute(route, {
        replies: [tool, done("not json"), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 1 } },
      })
      expect(r.exitCode).toBe(0)
      expect(shown(r)).toBe(route === "open-responses" ? null : "end_turn")
    })
  })
}

it("cut stream: open-responses with SSE: exit 1, and the stream ends with response.incomplete", async () => {
  const r = await runRoute("open-responses", {
    replies: [cut("part one "), cut("part two")],
    input: { orStream: true },
  })
  expect(r.error).toBeUndefined()
  expect(exitSpy).not.toHaveBeenCalled()
  expect(r.requests).toBe(2)
  expect(r.exitCode).toBe(1)
  expect(r.stderr).toBe(CUT_LINE)
  // Whole frames only: the last one is complete too.
  expect(r.stdout).toEndWith("\n\n")
  const frames = r.stdout
    .slice(0, -2)
    .split("\n\n")
    .map((frame) => {
      const [event, data, ...rest] = frame.split("\n")
      expect(rest).toEqual([])
      const json = JSON.parse((data as string).replace(/^data: /, "")) as Record<string, unknown>
      expect(event).toBe(`event: ${json.type as string}`)
      return json
    })
  expect(frames.map((f) => f.sequence_number)).toEqual(frames.map((_, i) => i))
  // The open item is closed, then one terminal event ends the stream.
  expect(frames.slice(-4).map((f) => f.type)).toEqual([
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.incomplete",
  ])
  const terminal = ["response.completed", "response.incomplete", "response.failed", "error"]
  expect(frames.filter((f) => terminal.includes(f.type as string)).length).toBe(1)
  expect(frames.at(-2)?.item).toMatchObject({ status: "incomplete" })
  expect(frames.at(-1)?.response).toMatchObject({
    status: "incomplete",
    incomplete_details: { reason: "stream_interrupted" },
    error: null,
  })
  // The partial text of both replies stays, and the deltas give the same text.
  const deltas = frames.filter((f) => f.type === "response.output_text.delta").map((f) => f.delta)
  expect(deltas.join("")).toBe(frames.at(-4)?.text as string)
  expect(deltas.join("")).toContain("part one ")
  expect(deltas.join("")).toContain("part two")
})

for (const route of EVENT_ROUTES) {
  it(`control: ${route}: a wrap-up whose final reply is cut keeps exit 143`, async () => {
    const source = new EventEmitter() as EventEmitter &
      Pick<NodeJS.Process, "on" | "removeListener">
    const r = await runRoute(route, {
      replies: [[], cut("final part")],
      onRequest: async (index, signal) => {
        if (index !== 0) return
        await new Promise<never>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          )
          source.emit("SIGTERM")
        })
      },
      input: {
        wrapUp: {
          signalSource: source,
          exitProcess: () => {},
          stderr: () => {},
          env: { [ENV_WRAP_UP_TOOLS]: "Report" },
          afterRunExitMs: 0,
        },
      },
    })
    expect(r.error).toBeUndefined()
    expect(r.requests).toBe(2)
    expect(r.exitCode).toBe(SIGTERM_EXIT_CODE)
    // SIGTERM ended this run, not the cut: no cut line and no cut reason.
    expect(r.stderr).toBe("")
    expect(r.stdout).toContain("final part")
    expect(r.stdout).not.toContain("truncatedReason")
    expect(r.stdout).not.toContain("stream_interrupted")
    if (route === "open-responses") return
    // The final reply has its `turn_completed`, so its stop reason stays.
    expect(lastLine(r)).toMatchObject({
      type: "result",
      outcome: "truncated",
      stopReason: "end_turn",
    })
  })
}
