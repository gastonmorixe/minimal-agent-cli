/**
 * CLI text of a summary that does not include all older messages, and of a
 * compaction that has nothing to summarize.
 *
 * @module startup/summary-cut-text.test
 */
import { afterEach, expect, test } from "bun:test"

import { CompactSummaryStreamError } from "@minimal-agent/core/errors"
import { clearModelRegistry, clearProviderRegistry } from "@minimal-agent/core/host/model-registry"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import { buildCompactNoticeBlock, createCompactHostCommand } from "../commands/compact.ts"
import {
  fixtureSideband,
  fixtureSyntheticTextResolver,
  textFixturesPresent,
} from "../test-utils/text-fixture-providers.ts"
import { renderTurnNotice } from "../ui/turn-notice.ts"

import { errorText } from "./core-text.ts"
import { turnNoticePlainText } from "./turn-notice-text.ts"

const CUT = { kind: "summary_input_cut", severity: "warn" } as const

afterEach(() => {
  clearModelRegistry()
  clearProviderRegistry()
  clearProviderPlugins()
})

test("both losses, with a session file", () => {
  const notice = {
    ...CUT,
    omittedMessages: 7,
    missingChars: 1234,
    transcriptSaved: true,
    sessionId: "abc",
  }
  expect(turnNoticePlainText(notice)).toBe(
    "[context] The history was too long for one summary. The model no longer sees " +
      "7 older messages and 1234 characters from the middle of another message. " +
      "The full transcript is in the session file abc.jsonl.",
  )
  expect(renderTurnNotice(notice)).toContain("7 older messages and 1234 characters")
})

test("one loss only, with no session file", () => {
  const one = turnNoticePlainText({
    ...CUT,
    omittedMessages: 1,
    missingChars: 0,
    transcriptSaved: false,
  })
  expect(one).toContain("no longer sees 1 older message. This session has no session file")
  const chars = turnNoticePlainText({
    ...CUT,
    omittedMessages: 0,
    missingChars: 5,
    transcriptSaved: false,
  })
  expect(chars).toContain("no longer sees 5 characters from the middle of a message.")
})

test("/compact shows the loss before the summary, and only when there is one", () => {
  const stats = {
    reason: "manual",
    kind: "local",
    messagesBefore: 12,
    messagesAfter: 7,
    checkpointText: "CHECKPOINT",
    summaryText: "SUMMARY",
  } as const
  const opts = { mode: "local", keepTail: 6 }
  expect(buildCompactNoticeBlock(stats, opts).body).toEqual(["CHECKPOINT"])
  const summaryCut = { omittedMessages: 6, missingChars: 0, transcriptSaved: false }
  const body = buildCompactNoticeBlock({ ...stats, summaryCut }, opts).body ?? []
  expect(body[0]).toContain("The model no longer sees 6 older messages.")
  expect(body.slice(1)).toEqual(["", "SUMMARY"])
})

test.skipIf(!textFixturesPresent())(
  "/compact with the real checkpoint text: the user reads the loss one time, the model still gets it",
  async () => {
    const { adapter } = registerTestProvider({ id: "p", models: [{ id: "m" }] })
    adapter.run = async function* () {
      yield { type: "text_delta", index: 0, text: "## Goal\nSUMMARY" }
      const usage = { inputTokens: 1, outputTokens: 1 }
      yield { type: "message_delta", stopReason: "end_turn", usage }
      yield { type: "message_stop" }
    }
    const core = new AgentCore({
      syntheticTextResolver: fixtureSyntheticTextResolver(),
      sideband: fixtureSideband(),
      auth: { type: "api-key", token: "x" },
      model: "m",
      providerId: "p",
      systemPrompt: "",
      maxTokens: 4096,
      toolRegistry: { list: () => [] },
      toolExecutor: { execute: async () => ({ content: "", isError: false }) },
      initialMessages: Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
        content: `m${i}`.padEnd(55_000, "x"),
      })),
      sendFn: async function* () {
        return { blocks: [], text: "", stopReason: "end_turn" }
      },
    })
    const result = await createCompactHostCommand(core).invoke({ argv: "focus=auth" } as never)
    if (result?.kind !== "notice" || !result.block) throw new Error("no notice block")
    const shown = result.block.body?.join("\n") ?? ""
    expect(shown.match(/\d+ older messages/g)).toHaveLength(1)
    expect(shown).toStartWith("The history was too long for one summary.")
    expect(shown).toEndWith("\n\n## Goal\nSUMMARY")
    expect(result.block.info).toContain("focus: auth")
    // The checkpoint of the model keeps its own line.
    const model = JSON.stringify(core.messages[0])
    expect(model).toContain("The summary does not include")
    expect(model).toContain("Focus (verbatim): auth")
  },
)

test("nothing to summarize: the error says so and names /compact tail", () => {
  const err = new CompactSummaryStreamError({
    retryable: false,
    category: "incomplete_summary",
    upstreamType: "empty_input",
  })
  expect(errorText(err)).toBe(
    "the history has no text to summarize, so no request was sent. The history did not change. " +
      "Use /compact tail (no model call, keeps only the last messages).",
  )
})
