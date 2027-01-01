/** `/compact` in the plain REPL: it says what the model no longer sees, and why. */

import { describe, expect, it } from "bun:test"

import type { CompactStats } from "@minimal-agent/core/host/compact-contract"
import { StatusBus } from "@minimal-agent/core/host/status-bus"

import { type ReplAgentLike, runRepl } from "./repl.ts"

const DONE: CompactStats = {
  reason: "manual",
  kind: "local",
  messagesBefore: 20,
  messagesAfter: 7,
  summaryText: "SUMMARY",
}

/** Type `/compact` one time and give the error output. */
async function compact(result: () => Promise<CompactStats>): Promise<string> {
  const lines = ["/compact", null]
  const chunks: string[] = []
  const write = (chunk: string | Uint8Array) => chunks.push(String(chunk)) > 0
  const agent: ReplAgentLike = {
    pluginLoader: () => null,
    compact: result,
    async *run() {
      yield* []
      throw new Error("no turn in this test")
    },
  }
  await runRepl(agent, {
    input: { read: async () => lines.shift() ?? null },
    output: { write, isTTY: false },
    errOutput: { write },
    statusBus: new StatusBus(),
  })
  return chunks.join("")
}

describe("/compact in the plain REPL", () => {
  it("a summary with a loss: one line with the count", async () => {
    const summaryCut = { omittedMessages: 3, missingChars: 0, transcriptSaved: false }
    const out = await compact(async () => ({ ...DONE, summaryCut }))
    expect(out).toContain("20 → 7 messages")
    expect(out.split("The model no longer sees 3 older messages.")).toHaveLength(2)
  })

  for (const [name, stats, cause] of [
    [
      "a send deny",
      { summaryError: { code: "send_denied", reason: "POLICY" } },
      "summary failed: the send policy hook denied the request: POLICY",
    ],
    [
      "an unknown model",
      { summaryError: { code: "unknown_model", model: "zz" } },
      'summary failed: the model "zz" is unknown',
    ],
    [
      "a send deny of the remote request",
      { remoteError: { code: "send_denied", reason: "POLICY" } },
      "remote unavailable: the send policy hook denied the request: POLICY",
    ],
  ] as const) {
    it(`${name}: no summary, so it says what is gone and why`, async () => {
      const remoteError = { code: "remote_unavailable" } as const
      const out = await compact(async () => ({
        ...DONE,
        summaryText: undefined,
        remoteError,
        ...stats,
      }))
      expect(out).toContain("20 → 7 messages")
      expect(out).toContain("There is no summary. The model now gets only the last 6 messages.")
      expect(out).toContain(cause)
      expect(out).not.toContain("no adapter.compact")
    })
  }

  it("a good summary with no remote path: no cause line, the user did not ask for remote", async () => {
    const remoteError = { code: "remote_unavailable" } as const
    const out = await compact(async () => ({ ...DONE, remoteError }))
    expect(out).not.toContain("There is no summary")
    expect(out).not.toContain("unavailable")
  })

  it("a summary with no loss: no such line", async () => {
    const out = await compact(async () => DONE)
    expect(out).toContain("20 → 7 messages")
    expect(out).not.toContain("no longer sees")
  })
})
