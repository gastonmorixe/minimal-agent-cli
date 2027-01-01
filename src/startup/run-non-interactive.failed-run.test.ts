/**
 * The end of a one-shot run that RETURNS the outcome `failed` (it does not
 * throw), on all four routes (text, json, stream-json, open-responses). Two
 * real causes: the repeat breaker (`repeated_tool_error`) and a halt of a
 * `tool.didBatch` hook. The real agent loop makes the outcome, over a fake
 * network client.
 *
 * No test here gives an `exit` hook, and `guard-process-exit.ts` makes a real
 * `process.exit` throw. So a run that resolves returned to its caller
 * (`main()`), and `process.exitCode` is the exit code of the process.
 *
 * @module startup/run-non-interactive.failed-run.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { join } from "node:path"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { NetworkClient, NetworkResponse } from "@minimal-agent/core/host/network"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import {
  type BuildAgentCoreDeps,
  openAgentCoreSession,
} from "@minimal-agent/core/host-kit/build-agent-core"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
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
const ABSENT = join(import.meta.dir, "no-such-file.txt")
const REPEATED = "The tool Read failed 4 times with the same input. The turn stopped."
const HALTED = "The tool.didBatch hook denied the operation"

const usage = { inputTokens: 1, outputTokens: 2 }
const START: Events = [
  { type: "message_start", messageId: "msg_1", modelId: MODEL, initialUsage: usage },
]

/** A reply that says `text` and reads `path`. */
function read(id: number, path: string, text = "partial"): Events {
  return [
    ...START,
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
    { type: "tool_use_start", index: 1, id: `toolu_${id}`, name: "Read" },
    {
      type: "tool_use_input_delta",
      index: 1,
      partialJson: JSON.stringify({ file_path: path }),
    },
    { type: "tool_use_stop", index: 1 },
    { type: "message_delta", stopReason: "tool_use", usage },
    { type: "message_stop" },
  ]
}

function done(text: string): Events {
  return [
    ...START,
    { type: "text_start", index: 0 },
    { type: "text_delta", index: 0, text },
    { type: "text_stop", index: 0 },
    { type: "message_delta", stopReason: "end_turn", usage },
    { type: "message_stop" },
  ]
}

/** Four replies with the same failing call: the repeat breaker stops the run. */
const repeats = (text?: string): Events[] => [1, 2, 3, 4].map((id) => read(id, ABSENT, text))

interface RunOptions {
  readonly replies: readonly Events[]
  readonly input?: Partial<RunNonInteractivePromptInput>
  /** The result of a `tool.didBatch` listener. */
  readonly didBatch?: (payload: unknown) => unknown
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
      request: () => {
        const events = opts.replies[requests++]
        if (events === undefined) throw new Error(`unexpected request ${requests}`)
        return Promise.resolve(
          new NetworkResponse({
            status: 200,
            headers: { "content-type": "text/event-stream" },
            transport: { id: "fake", protocol: "h2" },
            body: sseBodyFromEvents(events),
          }),
        )
      },
    },
  })
  let loader: PluginLoader | null = null
  if (opts.didBatch !== undefined) {
    loader = await PluginLoader.load({ roots: { embedded: [] }, logger: () => {} })
    loader.hooks().on("tool.didBatch", opts.didBatch, { caller: "plugin", source: "acme" })
  }
  const deps: BuildAgentCoreDeps = {
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    networkClient,
    loader,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
  }
  const agent = await InteractiveSession.create({ ...deps, writeTranscript: () => {} })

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
      openEventStreamSession: () => openAgentCoreSession({ ...deps, sessionId: "sid-failed" }),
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

function lines(r: RunResult): Array<Record<string, unknown>> {
  return r.stdout
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

/** The checks of each failed run: exit 1, and the reason in the format of the route. */
function expectFailed(route: Route, r: RunResult, reason: string, code?: string): void {
  // Resolved with no `process.exit`: the route returned to main().
  expect(r.error).toBeUndefined()
  expect(exitSpy).not.toHaveBeenCalled()
  // The reason first: a red run then shows which part is absent.
  if (route === "text") {
    expect(r.stderr).toStartWith(`error: ${reason}`)
    expect(r.stderr.split("\n")).toHaveLength(2)
    expect(r.stdout).not.toContain(reason)
  } else if (route === "open-responses") {
    const last = lines(r).at(-1)
    expect(last?.status).toBe("failed")
    const error = last?.error as { code: string; message: string }
    expect(error.message).toStartWith(reason)
    expect(error.code).toBe(code ?? "agent_error")
  } else {
    const all = lines(r)
    expect(all.at(-1)).toMatchObject({ type: "result", outcome: "failed" })
    const errors = all.filter((l) => l.type === "error")
    expect(errors).toHaveLength(1)
    if (code !== undefined) expect(errors[0]).toMatchObject({ code, message: reason })
    else {
      expect(errors[0]?.error).toMatchObject({
        kind: "LifecycleDeniedError",
        fields: { hook: "tool.didBatch", reason: "tests fail" },
      })
    }
  }
  expect(r.exitCode).toBe(1)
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
  describe(`a run that returns failed: ${route}`, () => {
    it("repeated_tool_error: exit 1 and the reason", async () => {
      const r = await runRoute(route, { replies: repeats() })
      expect(r.requests).toBe(4)
      expectFailed(route, r, REPEATED, "repeated_tool_error")
    })

    it("a tool.didBatch halt: exit 1 and the reason of the hook", async () => {
      const r = await runRoute(route, {
        replies: [read(1, import.meta.path)],
        didBatch: () => ({ halt: true, reason: "tests fail" }),
      })
      expect(r.requests).toBe(1)
      expectFailed(route, r, HALTED)
      expect(r.stdout + r.stderr).toContain("tests fail")
    })

    it("with a schema: no schema check, no retry, no unchecked answer", async () => {
      // The partial text matches the schema, and the run is still a failure.
      const r = await runRoute(route, {
        replies: [...repeats('{"answer":"ok"}'), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 2 } },
      })
      expect(r.requests).toBe(4)
      expectFailed(route, r, REPEATED, "repeated_tool_error")
      if (route === "text") expect(r.stdout).toBe("")
      else if (route !== "open-responses") expect("output" in (lines(r).at(-1) ?? {})).toBe(false)
    })

    it("a schema retry that fails: the last turn decides, no more retries", async () => {
      const r = await runRoute(route, {
        replies: [done("not json"), ...repeats(), done('{"answer":"ok"}')],
        input: { outputSchema: SCHEMA, oneShotRunOptions: { schemaRetries: 2 } },
      })
      expect(r.requests).toBe(5)
      expectFailed(route, r, REPEATED, "repeated_tool_error")
    })

    it("control: a hook that does not halt, then a good end: exit 0, no reason", async () => {
      const r = await runRoute(route, {
        replies: [read(1, import.meta.path), done("the end")],
        didBatch: (payload) => ({ payload }),
      })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(2)
      expect(r.stderr).toBe("")
      expect(r.stdout).toContain("the end")
      expect(r.exitCode).toBe(0)
    })

    it("control: a hook that ends the run (endRun): exit 0, no warning for tool_use", async () => {
      const r = await runRoute(route, {
        replies: [read(1, import.meta.path)],
        didBatch: (payload) => ({ payload: { ...(payload as object), endRun: true } }),
      })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(1)
      expect(r.stderr).toBe("")
      expect(r.stdout).not.toContain("stop_reason_unknown")
      expect(r.exitCode).toBe(0)
    })

    it("control: three equal failures, then a good end: exit 0", async () => {
      const r = await runRoute(route, { replies: [...repeats().slice(0, 3), done("the end")] })
      expect(r.error).toBeUndefined()
      expect(r.requests).toBe(4)
      expect(r.stderr).toBe("")
      expect(r.exitCode).toBe(0)
    })
  })
}

/** The start of the text of a `tool.didBatch` halt, before the reason of the hook. */
const HALT_PREFIX = `error: ${HALTED} (plugin acme): `
/** The longest reason on stderr, the sign of the cut included. */
const REASON_MAX = 220

const DIRTY_REASONS = [
  {
    name: "line breaks",
    reason: "tests fail\n  a.test.ts\r\n\tb.test.ts\rend\n",
    clean: "tests fail a.test.ts b.test.ts end",
  },
  {
    name: "ESC and control codes",
    reason: "\x1b[31mtests\x1b[0m \x1b]0;title\x07fail\x1b[2J\x07\x00 \x9b1mnow",
    clean: "tests fail now",
  },
] as const

/** An agent whose run returns `failed` with this message in its `error` event. */
function failedAgent(message: string): RunNonInteractivePromptInput["agent"] {
  return {
    // biome-ignore lint/correctness/useYield: the run gives no text.
    run: async function* () {
      return { outcome: "failed", error: { type: "error", message } }
    },
  } as unknown as RunNonInteractivePromptInput["agent"]
}

for (const schema of [undefined, SCHEMA]) {
  describe(`the reason is one clean stderr line: text${schema ? ", --output-schema" : ""}`, () => {
    const halt = (reason: string): Promise<RunResult> =>
      runRoute("text", {
        replies: [read(1, import.meta.path)],
        didBatch: () => ({ halt: true, reason }),
        input: { outputSchema: schema },
      })
    const expectEnd = (r: RunResult): void => {
      expect(r.error).toBeUndefined()
      expect(r.exitCode).toBe(1)
      if (schema) expect(r.stdout).toBe("")
    }

    for (const { name, reason, clean } of DIRTY_REASONS) {
      it(name, async () => {
        const r = await halt(reason)
        expect(r.stderr).toBe(`${HALT_PREFIX}${clean}\n`)
        expectEnd(r)
      })
    }

    it("a very long text is cut, with a sign of the cut", async () => {
      const r = await halt("x".repeat(200_000))
      // The length first: a red run then does not print the full text.
      expect(r.stderr.length).toBe("error: ".length + REASON_MAX + 1)
      expect(r.stderr).toStartWith(`${HALT_PREFIX}xxx`)
      expect(r.stderr).toEndWith("x…\n")
      expectEnd(r)
    })

    it("the cut does not split a surrogate pair, and 220 characters stay whole", async () => {
      const run = (message: string): Promise<RunResult> =>
        runRoute("text", {
          replies: [],
          input: { agent: failedAgent(message), outputSchema: schema },
        })
      const whole = "y".repeat(REASON_MAX)
      expect((await run(whole)).stderr).toBe(`error: ${whole}\n`)
      const head = "y".repeat(REASON_MAX - 2)
      expect((await run(`${head}\u{1f600}zz`)).stderr).toBe(`error: ${head}…\n`)
    })

    for (const message of ["", " \r\n\t ", "\x1b[31m\n\x1b[0m\x07"]) {
      it(`no text after cleaning: ${JSON.stringify(message)}`, async () => {
        const r = await runRoute("text", {
          replies: [],
          input: { agent: failedAgent(message), outputSchema: schema },
        })
        expect(r.stderr).toBe("error: the run failed\n")
        expectEnd(r)
      })
    }
  })
}

it("json keeps the full reason of the hook", async () => {
  const reason = `\x1b[31mtests\nfail ${"x".repeat(200_000)}`
  const r = await runRoute("json", {
    replies: [read(1, import.meta.path)],
    didBatch: () => ({ halt: true, reason }),
  })
  const event = lines(r).find((l) => l.type === "error")
  const error = event?.error as { fields: { reason: string } } | undefined
  expect(error?.fields.reason === reason).toBe(true)
  expect(r.exitCode).toBe(1)
})
