/**
 * A context overflow that the provider sends with a code that core does not know.
 * The retries stop at their limit. Both REPL paths then read the text of the server
 * and start one compaction, so a host must not replace that text.
 *
 * @module repl.context-unknown-code.test
 */

import { afterAll, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { deltaFrameError } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { EditorController } from "./editor-controller.ts"
import { InteractiveSession } from "./interactive-session.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

/** A session whose requests throw `error()` while `fails()` is true. No wait is real. */
async function sessionOf(error: () => unknown, fails: () => boolean) {
  const session = await InteractiveSession.create({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    sendFn: async function* () {
      if (fails()) throw error()
      yield "fine\n"
      return { blocks: [{ type: "text", text: "fine\n" }], text: "fine\n", stopReason: "end_turn" }
    },
    loader: null,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
  } as never)
  const core = session.agentCore() as unknown as { retryPolicy: object }
  const clock = { now: () => Date.now(), sleep: async () => {} }
  core.retryPolicy = { ...core.retryPolicy, clock, random: () => 0 }
  return session
}

mkdirSync(join(process.cwd(), "tmp"), { recursive: true })
const sessionsDir = mkdtempSync(join(process.cwd(), "tmp", "retry-limit-"))
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }))

/** A real session that overflows behind an unknown code until the compaction. */
async function overflowing() {
  const seen = { runs: 0, compacts: 0, rollbacks: 0 }
  const session = await sessionOf(
    () => deltaFrameError({ code: "new_code", message: "Your input exceeds the context window" }),
    () => seen.compacts === 0,
  )
  const agent = {
    pluginLoader: () => null,
    run: (...args: Parameters<InteractiveSession["run"]>) => {
      seen.runs++
      return session.run(...args)
    },
    history: () => [{ role: "user", content: "too big" }],
    rollbackPendingTurn: () => {
      seen.rollbacks++
      return true
    },
    compact: async () => {
      seen.compacts++
      return { reason: "exceeded", kind: "local", messagesBefore: 9, messagesAfter: 7 }
    },
  } as unknown as ReplAgentLike
  return { agent, seen }
}

class FakeInput extends EventEmitter {
  isTTY = true
  setEncoding = () => this
  resume = () => this
  pause = () => this
  setRawMode = () => this
}

function fakeOutput(isTTY: boolean) {
  const out = { text: "" }
  const write = (chunk: string | Uint8Array) => {
    out.text += String(chunk)
    return true
  }
  return { out, stream: { isTTY, columns: 400, rows: 24, write } as never }
}

async function runPlain(agent: ReplAgentLike): Promise<string> {
  const { out, stream } = fakeOutput(false)
  const lines = ["too big", null]
  await runRepl(agent, {
    input: { read: async () => lines.shift() ?? null } as never,
    output: stream,
    errOutput: stream,
    statusBus: new StatusBus(),
  })
  return out.text
}

async function runLive(agent: ReplAgentLike): Promise<string> {
  const { out, stream } = fakeOutput(true)
  const stdin = new FakeInput()
  const compositor = new Compositor({ output: stream })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as never,
    output: stream,
  })
  const repl = runRepl(agent, {
    output: stream,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: `ma-unknown-code-${randomUUID()}`,
    sessionsDir,
  })
  await Bun.sleep(20)
  stdin.emit("data", "too big")
  stdin.emit("data", "\r")
  for (let i = 0; i < 100 && !out.text.includes("fine"); i++) await Bun.sleep(20)
  for (let i = 0; i < 3; i++) stdin.emit("data", "\x03")
  await repl
  return out.text
}

it("plain and live REPL: one compaction, then the answer, and the server text is shown", async () => {
  const results: unknown[] = []
  for (const run of [runPlain, runLive]) {
    const { agent, seen } = await overflowing()
    const text = await run(agent)
    results.push({
      ...seen,
      shown: text.includes("exceeds the context window"),
      fine: text.includes("fine"),
    })
  }
  const recovered = { runs: 2, compacts: 1, rollbacks: 0, shown: true, fine: true }
  expect(results).toEqual([recovered, recovered])
}, 30_000)
