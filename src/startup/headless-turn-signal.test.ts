/**
 * A stop while a tool runs, in the hosts with no terminal UI.
 *
 * - A worker (`-p` with the wrap-up env) and a host mode go on after the first
 *   signal, so the turn signal of the provider (`RunContext.turnSignal`) must
 *   abort during the tool.
 * - An ordinary `-p` run has no signal handler: SIGINT and SIGTERM end the
 *   process, so no waiting call of a provider can run later.
 *
 * @module host/startup/headless-turn-signal.test
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntime } from "@minimal-agent/core"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import { createLifecyclePort } from "@minimal-agent/core/host-kit/build-agent-core"
import type { HostModeContext } from "@minimal-agent/core/host-kit/host-mode"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"
import type { ReplAgentLike } from "../repl.ts"
import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { ENV_WRAP_UP_TOOLS } from "./headless-wrap-up.ts"
import { runHostMode } from "./run-host-mode.ts"
import { runNonInteractivePrompt } from "./run-non-interactive.ts"

const auth: AuthResult = { type: "provider", auth: { kind: "api-key", key: "k" } }
const usage = { inputTokens: 1, outputTokens: 1 }
const MODEL = "headless-signal-model"
const PROVIDER = "headless-signal-prov"

let seen: { turn: AbortSignal | undefined; attempt: AbortSignal | undefined }[] = []
/** The tool call of the first reply. */
let tool: { name: string; input: Record<string, unknown> }
const savedExitCode = process.exitCode
beforeEach(() => {
  seen = []
  tool = { name: "Wait", input: {} }
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* (req, _model, ctx) {
    seen.push({ turn: ctx.turnSignal, attempt: req.signal })
    yield { type: "message_start", messageId: "m", modelId: MODEL, initialUsage: usage }
    if (seen.length === 1) {
      yield { type: "tool_use_start", index: 0, id: "a", name: tool.name }
      yield { type: "tool_use_stop", index: 0, input: tool.input }
      yield { type: "message_delta", stopReason: "tool_use", usage }
    } else {
      yield { type: "message_delta", stopReason: "end_turn", usage }
    }
    yield { type: "message_stop" }
  }
})
afterEach(() => {
  process.exitCode = savedExitCode
})

/** The two signals of the first request: aborted or not. */
const first = () => [seen[0]?.turn?.aborted, seen[0]?.attempt?.aborted]

/** A session whose tool calls `stop` and reads the signals before and after. */
function sessionWithTool(stop: () => void, log: unknown[]) {
  return createRuntime().openSession({
    auth,
    model: MODEL,
    providerId: PROVIDER,
    toolRegistry: {
      list: () => [{ name: "Wait", description: "", input_schema: { type: "object" } }],
    },
    toolExecutor: {
      execute: async () => {
        log.push(first())
        stop()
        log.push(first())
        return { content: "stopped", isError: true }
      },
    },
  })
}

const BEFORE_AND_AFTER = [
  [false, false],
  [true, false],
]

describe("a stop while a tool runs aborts the turn signal of the provider", () => {
  it("a worker: SIGTERM, then the final turn has a signal of its own", async () => {
    const signals = new EventEmitter()
    const log: unknown[] = []
    const session = sessionWithTool(() => signals.emit("SIGTERM"), log)
    await runNonInteractivePrompt({
      agent: {} as ReplAgentLike,
      prompt: "go",
      formatterCmd: undefined,
      showHeader: false,
      wantJsonOutput: false,
      outputSchema: undefined,
      loader: null,
      cwd: process.cwd(),
      outputFormat: "stream-json",
      openEventStreamSession: async () => session,
      stdout: () => {},
      stderr: () => {},
      exit: (() => {}) as unknown as (code: number) => never,
      wrapUp: {
        signalSource: signals as never,
        exitProcess: () => {},
        stderr: () => {},
        env: { [ENV_WRAP_UP_TOOLS]: "Wait" },
      },
    })
    expect(log).toEqual(BEFORE_AND_AFTER)
    // The final turn sent a request, so the stop really came.
    expect(seen.length).toBeGreaterThan(1)
    for (const later of seen.slice(1)) {
      expect(later.turn).not.toBe(seen[0]?.turn)
      expect(later.turn?.aborted).toBe(false)
    }
  })

  for (const [what, viaProcess] of [
    ["SIGTERM (ctx.abort)", true],
    ["the cancel of a client", false],
  ] as const) {
    it(`a host mode: ${what}`, async () => {
      const signals = new EventEmitter()
      const cancel = new AbortController()
      const dir = mkdtempSync(join(tmpdir(), "ma-host-signal-"))
      const started = join(dir, "started")
      tool = { name: "Bash", input: { command: `touch ${started}; sleep 30` } }
      const log: unknown[] = []
      const handler = async (ctx: HostModeContext): Promise<number> => {
        const session = await ctx.runtime.openSession()
        const run = session.run("go", {
          emitDeltas: true,
          signal: viaProcess ? ctx.abort : cancel.signal,
        })
        while (!existsSync(started)) await Bun.sleep(5)
        log.push(first())
        if (viaProcess) signals.emit("SIGTERM")
        else cancel.abort()
        log.push(first())
        await run.result.catch(() => undefined)
        await session.close()
        return 0
      }
      const loader = {
        findHostMode: () => ({
          spec: { id: "test", description: "", entry: { type: "module", path: "x.ts" } },
          pluginId: "p",
          packageDir: "/",
          entryAbsolute: "/x.ts",
          handler,
        }),
        hooks: () => ({
          emitChain: async (_channel: string, payload: unknown) => ({ payload, halted: false }),
        }),
      }
      await runHostMode({
        hostModeId: "test",
        hostModeArgv: [],
        promptSource: { kind: "none" },
        loader: loader as never,
        sessionDeps: {
          auth,
          model: MODEL,
          providerId: PROVIDER,
          loader: null,
          modeManager: null,
          store: null,
          blobStore: null,
          saveEcho: null,
          turnAttachments: [],
        },
        sessionId: "sid-turn-signal",
        hostLifecycle: createLifecyclePort(null),
        stderr: { write: () => true },
        exitProcess: () => {},
        signalSource: signals as never,
      })
      rmSync(dir, { recursive: true, force: true })
      expect(log).toEqual(BEFORE_AND_AFTER)
      expect(seen).toHaveLength(1)
    })
  }
})

describe("an ordinary -p run: a signal while a tool runs ends the process", () => {
  const iso = isolatedCliEnv({ prefix: "ma-headless-signal-" })
  afterAll(() => iso.cleanup())
  const child = join(import.meta.dir, "fixtures", "headless-tool-child.ts")

  for (const route of ["text", "stream-json"]) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      it(`${route}: ${signal}`, async () => {
        const env: Record<string, string | undefined> = { ...iso.env }
        delete env[ENV_WRAP_UP_TOOLS]
        const p = Bun.spawn(["bun", "run", child, route], { stdout: "pipe", stderr: "pipe", env })
        let err = ""
        for await (const chunk of p.stderr) {
          err += new TextDecoder().decode(chunk)
          if (err.includes("TOOL")) p.kill(signal)
        }
        await p.exited
        // The tool runs for 60 s, so only the signal can end the process.
        expect(p.signalCode).toBe(signal)
        expect(err.match(/REQUEST/g)).toHaveLength(1)
      }, 20_000)
    }
  }
})
