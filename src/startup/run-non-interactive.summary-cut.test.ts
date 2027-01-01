/**
 * A one-shot run with an automatic compaction whose summary does not include
 * the oldest messages. The run completes, and each route shows it one time with
 * the count. The stdout of the text route holds only the answer.
 *
 * @module startup/run-non-interactive.summary-cut.test
 */

import { afterEach, beforeEach, expect, it } from "bun:test"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import {
  type BuildAgentCoreDeps,
  openAgentCoreSession,
} from "@minimal-agent/core/host-kit/build-agent-core"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import {
  clearPendingCompact,
  createContextCompactApi,
} from "../../node_modules/@minimal-agent/core/src/plugins/host/providers/context-compact.ts"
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
  clearPendingCompact()
}
beforeEach(() => {
  clearAll()
  const { adapter } = registerTestProvider({ id: PROVIDER, models: [{ id: MODEL }] })
  adapter.run = async function* (req) {
    const usage = { inputTokens: 1, outputTokens: 2 }
    const text = req.purpose === "compaction" ? "SUMMARY" : "the answer"
    yield { type: "message_start", messageId: "m", modelId: MODEL, initialUsage: usage }
    yield { type: "text_start", index: 0 }
    yield { type: "text_delta", index: 0, text }
    yield { type: "text_stop", index: 0 }
    yield { type: "message_delta", stopReason: "end_turn", usage }
    yield { type: "message_stop" }
  }
})
afterEach(clearAll)

async function runRoute(route: "text" | "json" | "stream-json" | "open-responses") {
  const deps: BuildAgentCoreDeps = {
    auth: AUTH,
    model: MODEL,
    providerId: PROVIDER,
    loader: null,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
    syntheticTextProviders: [
      {
        kinds: ["compact.summary_system", "compact.local_checkpoint"],
        text: (kind) => `[${kind}]`,
      },
    ],
    initialMessages: Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `m${i}`.padEnd(50_000, "x"),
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
  // The queue that the model tool `CompactContext` fills.
  await createContextCompactApi().requestCompact({ reason: "auto", mode: "local" })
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
      openEventStreamSession: async () => openAgentCoreSession({ ...deps, sessionId: "sid-sum" }),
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
  return { stdout, stderr, exitCode }
}

it("text: the warning is on stderr one time, and stdout holds only the answer", async () => {
  const r = await runRoute("text")
  expect(r.exitCode ?? 0).toBe(0)
  expect(r.stdout.trim()).toBe("the answer")
  expect(r.stderr.match(/warning: /g)).toHaveLength(1)
  expect(r.stderr).toContain("no longer sees 4 older messages and 35082 characters")
  expect(r.stderr).toContain("the older messages are not saved")
}, 30_000)

for (const route of ["json", "stream-json"] as const) {
  it(`${route}: one notice line with the count, and nothing on stderr`, async () => {
    const r = await runRoute(route)
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type?: string; notice?: { kind: string } })
    const notices = lines.filter((l) => l.type === "notice").map((l) => l.notice)
    expect(notices).toMatchObject([
      {
        kind: "summary_input_cut",
        omittedMessages: 4,
        missingChars: 35_082,
        transcriptSaved: false,
      },
    ])
    expect(r.stderr).toBe("")
    expect(r.exitCode ?? 0).toBe(0)
  }, 30_000)
}

it("open-responses: the kind and the count are in metadata", async () => {
  const r = await runRoute("open-responses")
  expect(JSON.parse(r.stdout)).toMatchObject({
    status: "completed",
    metadata: { notice: "summary_input_cut", omitted_messages: "4", missing_chars: "35082" },
  })
  expect(r.exitCode ?? 0).toBe(0)
}, 30_000)
