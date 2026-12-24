/**
 * `proxySpeedup` of the interactive session: it reaches each send, and a
 * `/model` or `/provider` switch to a model that the delta proxy cannot serve
 * gives an error and changes nothing.
 *
 * @module interactive-session.proxy-speedup.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import {
  clearModelRegistry,
  clearProviderRegistry,
  registerModel,
} from "@minimal-agent/core/host/model-registry"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import type { ProxySpeedupConfig } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import type { CommandContext } from "@minimal-agent/core/plugin-api/types/plugin"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import { createTargetHostCommands } from "./commands/target-commands.ts"
import { InteractiveSession } from "./interactive-session.ts"
import type {
  TestSendParams as SendOptions,
  TestSendResult as StreamedResponse,
} from "./test-utils/transport-types.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const PROXY: ProxySpeedupConfig = { endpoint: "https://delta.example.com", key: "sk-delta-secret" }

function clearRegistries(): void {
  clearProviderPlugins()
  clearModelRegistry()
  clearProviderRegistry()
}

function register(providerId: string, surfaces: Record<string, string>): void {
  const ids = Object.keys(surfaces)
  const { models } = registerTestProvider({ id: providerId, models: ids.map((id) => ({ id })) })
  for (const m of models) registerModel({ ...m, surfaceId: surfaces[m.id] ?? m.surfaceId })
}

beforeEach(() => {
  clearRegistries()
  register("beta", {
    "beta-chat": "openai-chat-completions",
    "beta-chat-2": "openai-chat-completions",
    "beta-messages": "anthropic-messages",
  })
  register("gamma", { "gamma-responses": "openai-responses" })
})

afterEach(clearRegistries)

async function open(proxySpeedup?: ProxySpeedupConfig) {
  const sent: SendOptions[] = []
  const sendFn = async function* (opts: SendOptions): AsyncGenerator<string, StreamedResponse> {
    sent.push(opts)
    yield "ok"
    return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
  }
  const session = await InteractiveSession.create({
    auth: AUTH,
    model: "beta-chat",
    providerId: "beta",
    sendFn,
    loader: null,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
    ...(proxySpeedup ? { proxySpeedup } : {}),
  })
  const commands = createTargetHostCommands({
    core: () => session.agentCore(),
    discover: () => [
      { providerId: "gamma", displayName: "Gamma", authKind: "api-key", source: "store" },
    ],
    resolveAuth: async () => AUTH,
  })
  const command = async (name: string, argv: string) =>
    commands.find((c) => c.spec.name === name)?.invoke({ argv } as CommandContext)
  return { session, sent, command }
}

describe("InteractiveSession proxySpeedup", () => {
  it("reaches each send, and only when it is set", async () => {
    for (const proxy of [PROXY, undefined]) {
      const { session, sent } = await open(proxy)
      const run = session.run("hi")
      while (!(await run.next()).done) {
        // drain
      }
      expect(sent).toHaveLength(1)
      expect(sent[0]?.proxySpeedup).toEqual(proxy)
    }
  })

  it("/model and /provider reject an incompatible model and keep the target", async () => {
    const { session, command } = await open(PROXY)
    for (const [name, argv, surface] of [
      ["model", "beta-messages", "anthropic-messages"],
      ["provider", "gamma gamma-responses", "openai-responses"],
    ] as const) {
      const result = await command(name, argv)
      expect(result?.kind).toBe("error")
      const text = JSON.stringify(result)
      expect(text).toContain(surface)
      expect(text).toContain("proxy speedup")
      expect(text).not.toContain("sk-delta-secret")
      expect(session.agentCore().getTarget()).toMatchObject({
        providerId: "beta",
        model: "beta-chat",
      })
    }
  })

  it("/model accepts a compatible model, and any model with no proxy", async () => {
    const withProxy = await open(PROXY)
    expect((await withProxy.command("model", "beta-chat-2"))?.kind).toBe("notice")
    expect(withProxy.session.getModel()).toBe("beta-chat-2")

    const without = await open()
    expect((await without.command("model", "beta-messages"))?.kind).toBe("notice")
    expect(without.session.getModel()).toBe("beta-messages")
  })
})
