/**
 * `/compact` in the plain REPL while the quota of the provider is used up: one
 * line names the cause and the reset time, and Ctrl+C ends the wait with the
 * history kept. A real session and the real key reader run with a fake terminal.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"

import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import { RawInput } from "./input/input.ts"
import { InteractiveSession } from "./interactive-session.ts"
import { runRepl } from "./repl.ts"

const MODEL = "test-model-1"
const PROVIDER = "test-prov"

class FakeTerminal extends EventEmitter {
  isTTY = true
  setEncoding = () => this
  resume = () => this
  pause = () => this
  setRawMode = () => this
}

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
}
let requests = 0
beforeEach(() => {
  clearAll()
  requests = 0
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* () {
    requests += 1
    yield* []
    throw Object.assign(new Error("quota"), {
      errorClass: "recoverable",
      recovery: "wait_for_quota",
      streamErrorType: "rate_limit_error",
      resetAt: Date.now() + 3 * 3_600_000,
    })
  }
})
afterEach(clearAll)

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

describe("/compact in the plain REPL with a quota wait", () => {
  for (const [name, key] of [
    ["the plain byte", "\x03"],
    ["the Kitty sequence", "\x1b[99;5u"],
    ["the xterm sequence", "\x1b[27;5;99~"],
  ] as const) {
    it(`one line with the reset time, and Ctrl+C (${name}) ends the wait`, async () => {
      const history = Array.from({ length: 16 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `m${i}`,
      }))
      const agent = await InteractiveSession.create({
        auth: { type: "provider", auth: { kind: "api-key", key: "test-token" } },
        model: MODEL,
        providerId: PROVIDER,
        loader: null,
        modeManager: null,
        store: null,
        blobStore: null,
        saveEcho: null,
        turnAttachments: [],
        initialMessages: history,
        syntheticTextProviders: [
          { kinds: ["compact.summary_system"], text: () => "Summarize the conversation." },
        ],
      })
      const terminal = new FakeTerminal()
      const input = new RawInput("> ", "... ")
      const chunks: string[] = []
      const write = (chunk: string | Uint8Array) => chunks.push(String(chunk)) > 0
      const out = () => chunks.join("")
      Object.assign(input, { stdin: terminal, output: { write } })

      const ended = runRepl(agent, {
        input,
        output: { write, isTTY: false },
        errOutput: { write },
        statusBus: new StatusBus(),
      })
      await until(() => terminal.listenerCount("data") > 0)
      terminal.emit("data", "/compact\r")
      await until(() => out().includes("waiting for quota reset at "))
      expect(out()).toContain("(rate_limit_error)")
      expect(out()).toContain("Ctrl+C stops it and keeps the history.")

      terminal.emit("data", key)
      await until(() => out().includes("you stopped it. The history did not change."))
      expect(out().split("waiting for quota reset")).toHaveLength(2)
      expect(requests).toBe(1)
      expect(agent.history()).toEqual(history)

      // The REPL goes on: it reads the next key, and Ctrl+C at the prompt ends it.
      await until(() => terminal.listenerCount("data") > 0)
      terminal.emit("data", "\x03")
      await ended
    })
  }
})
