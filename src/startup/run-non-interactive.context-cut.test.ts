/**
 * A one-shot run whose context overflows, with no provider compaction: the run
 * completes, and each route shows the cut one time. The text route writes it to
 * stderr, and its stdout holds only the answer.
 *
 * @module startup/run-non-interactive.context-cut.test
 */

import { afterEach, beforeEach, expect, it } from "bun:test"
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
import { runNonInteractivePrompt } from "./run-non-interactive.ts"
import { resetStreamJsonWriterForTests } from "./stream-json-writer.ts"

const MODEL = "test-model-1"
const PROVIDER = "test-prov"
const AUTH: AuthResult = { type: "provider", auth: { kind: "api-key", key: "test-token" } }

function clearAll(): void {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
  resetStreamJsonWriterForTests()
}
beforeEach(() => {
  clearAll()
  registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
})
afterEach(clearAll)

async function runRoute(route: "text" | "json" | "stream-json" | "open-responses") {
  let requests = 0
  const usage = { inputTokens: 1, outputTokens: 2 }
  const networkClient = new NetworkClient({
    primary: {
      id: "fake",
      request: async () => {
        requests += 1
        if (requests === 1) {
          throw Object.assign(new Error("context_length_exceeded"), {
            errorClass: "recoverable",
            recovery: "compact",
            streamErrorType: "context_length_exceeded",
          })
        }
        return new NetworkResponse({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          transport: { id: "fake", protocol: "h2" },
          body: sseBodyFromEvents([
            { type: "message_start", messageId: "m", modelId: MODEL, initialUsage: usage },
            { type: "text_start", index: 0 },
            { type: "text_delta", index: 0, text: "the answer" },
            { type: "text_stop", index: 0 },
            { type: "message_delta", stopReason: "end_turn", usage },
            { type: "message_stop" },
          ]),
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
    initialMessages: Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `m${i}`,
    })),
  }
  const agent = await InteractiveSession.create(deps)
  const saved = { out: process.stdout.write, err: process.stderr.write, code: process.exitCode }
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
      openEventStreamSession: async () => openAgentCoreSession({ ...deps, sessionId: "sid-cut" }),
      exit: ((code: number) => {
        throw new Error(`exit ${code}`)
      }) as never,
    })
  } finally {
    process.stdout.write = saved.out
    process.stderr.write = saved.err
  }
  const exitCode = process.exitCode
  process.exitCode = saved.code ?? 0
  return { stdout, stderr, requests, exitCode }
}

const KIND = "context_cut_no_summary"

it("text: the warning is on stderr one time, and stdout holds only the answer", async () => {
  const r = await runRoute("text")
  expect(r.requests).toBe(2)
  expect(r.exitCode ?? 0).toBe(0)
  expect(r.stdout.trim()).toBe("the answer")
  expect(r.stderr.match(/warning: The context was full/g)).toHaveLength(1)
  expect(r.stderr).toContain("only the last 6 messages")
  expect(r.stderr).toContain("the older messages are not saved")
}, 30_000)

for (const route of ["json", "stream-json"] as const) {
  it(`${route}: one notice line, and nothing on stderr`, async () => {
    const r = await runRoute(route)
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type?: string; notice?: { kind: string } })
    const notices = lines.filter((l) => l.type === "notice").map((l) => l.notice)
    expect(notices).toMatchObject([{ kind: KIND, keptMessages: 6, transcriptSaved: false }])
    expect(r.stderr).toBe("")
    expect(r.exitCode ?? 0).toBe(0)
  }, 30_000)
}

it("open-responses: the kind is in metadata.notice", async () => {
  const r = await runRoute("open-responses")
  expect(JSON.parse(r.stdout)).toMatchObject({ status: "completed", metadata: { notice: KIND } })
  expect(r.exitCode ?? 0).toBe(0)
}, 30_000)
