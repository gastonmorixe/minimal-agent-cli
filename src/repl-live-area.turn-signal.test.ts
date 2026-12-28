/**
 * Escape, Ctrl+C and Alt+M while a tool runs: each one aborts the turn signal
 * that core gives to the provider (`RunContext.turnSignal`). Real key bytes,
 * the real editor, REPL, core and `Bash` tool. The provider is a fake.
 *
 * @module repl-live-area.turn-signal.test
 */

import { describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { ModeManager } from "@minimal-agent/core/host-kit/modes"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"
import { abortBus } from "./bus/abort-bus.ts"
import { EditorController } from "./editor-controller.ts"
import { runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

class FakeTTYInput extends EventEmitter {
  isTTY = true
  setEncoding(_e: BufferEncoding): this {
    return this
  }
  resume(): this {
    return this
  }
  pause(): this {
    return this
  }
  setRawMode(_v: boolean): this {
    return this
  }
  send(chunk: string): void {
    this.emit("data", chunk)
  }
}

const usage = { inputTokens: 1, outputTokens: 1 }

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout")
    await Bun.sleep(10)
  }
}

/**
 * Start a turn whose tool writes a file and then runs for 30 s. When the file
 * is there, send `key` and read the two signals.
 */
async function press(key: string, before: (modes: ModeManager) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "ma-turn-signal-"))
  const started = join(dir, "started")
  const seen: { turn?: AbortSignal; attempt?: AbortSignal; ended: boolean }[] = []
  const { adapter } = registerTestProvider({ id: "keys-prov", models: [{ id: "keys-model" }] })
  adapter.run = async function* (req, _model, ctx) {
    const entry = { turn: ctx.turnSignal, attempt: req.signal, ended: false }
    seen.push(entry)
    yield { type: "message_start", messageId: "m", modelId: "keys-model", initialUsage: usage }
    if (seen.length === 1) {
      yield { type: "tool_use_start", index: 0, id: "a", name: "Bash" }
      yield { type: "tool_use_stop", index: 0, input: { command: `touch ${started}; sleep 30` } }
      yield { type: "message_delta", stopReason: "tool_use", usage }
    } else {
      yield { type: "message_delta", stopReason: "end_turn", usage }
    }
    yield { type: "message_stop" }
    entry.ended = true
  }
  const modeManager = new ModeManager([{ id: "ask", label: "ASK" }])
  const core = await buildTestCore({
    auth: { type: "provider", auth: { kind: "api-key", key: "k" } },
    model: "keys-model",
    providerId: "keys-prov",
    modeManager,
  })
  const stdin = new FakeTTYInput()
  const output = { isTTY: true, columns: 80, rows: 24, write: () => true }
  const compositor = new Compositor({ output: output as any })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as any,
    output: output as any,
  })
  const agent = Object.assign(core, { pluginLoader: () => null, modes: () => modeManager })
  const done = runRepl(agent as any, {
    output: output as any,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
  })
  await Promise.resolve()
  stdin.send("go")
  stdin.send("\r")
  await until(() => seen[0]?.ended === true && existsSync(started))
  const first = seen[0]!
  const running = { turn: first.turn?.aborted, attempt: first.attempt?.aborted }
  before(modeManager)
  stdin.send(key)
  await until(() => first.turn?.aborted === true).catch(() => undefined)
  const after = { turn: first.turn?.aborted, attempt: first.attempt?.aborted }
  await until(() => !abortBus.isTurnInFlight())
  editor.emit("cancel")
  await done
  rmSync(dir, { recursive: true, force: true })
  return { running, after }
}

describe("a key while a tool runs aborts the turn signal of the provider", () => {
  const expected = {
    running: { turn: false, attempt: false },
    after: { turn: true, attempt: false },
  }
  it("Escape", async () => {
    expect(await press("\x1b")).toEqual(expected)
  }, 15_000)

  it("Ctrl+C", async () => {
    expect(await press("\x03")).toEqual(expected)
  }, 15_000)

  it("Alt+M with a mode change that waits", async () => {
    expect(await press("\x1bm", (modes) => modes.setMode("ask"))).toEqual(expected)
  }, 15_000)
})
