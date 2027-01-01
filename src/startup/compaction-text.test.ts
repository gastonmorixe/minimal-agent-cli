/**
 * CLI text of a summary that failed, and of the two compaction notices. Each
 * text says what happened to the history and what the user can do.
 *
 * @module startup/compaction-text.test
 */
import { describe, expect, test } from "bun:test"

import { CompactSummaryStreamError } from "@minimal-agent/core/errors"
import { parseCompactArgs } from "@minimal-agent/core/host/compact-contract"

import { renderTurnNotice } from "../ui/turn-notice.ts"

import { errorText } from "./core-text.ts"
import { turnNoticePlainText } from "./turn-notice-text.ts"

describe("a compaction summary that failed", () => {
  const base = { retryable: false, category: "incomplete_summary" }

  test("names the reason, the history and the ways out", () => {
    const text = errorText(new CompactSummaryStreamError({ ...base, upstreamType: "max_tokens" }))
    expect(text).toBe(
      "the model gave no complete summary (max_tokens). The history did not change. " +
        "Try /compact again, use /compact tail (no model call, keeps only the last messages), " +
        "or change the model.",
    )
  })

  test("a failed request keeps the provider message", () => {
    const err = new CompactSummaryStreamError({
      retryable: true,
      category: "request_failed",
      detail: "HTTP 500",
    })
    expect(errorText(err)).toContain("the summary request failed (HTTP 500). The history did not")
    expect(errorText(err)).toContain("/compact tail")
  })

  test("the commands in the text are commands that /compact accepts", () => {
    expect(parseCompactArgs("tail")).toEqual({ mode: "tail" })
    expect(parseCompactArgs("tail tail=0")).toEqual({ mode: "tail", keepTail: 0 })
  })
})

describe("compaction notices", () => {
  const cut = { kind: "context_cut_no_summary", severity: "warn" } as const
  const saved = { ...cut, keptMessages: 5, transcriptSaved: true, sessionId: "abc" }
  const memory = { ...cut, keptMessages: 1, transcriptSaved: false }

  test("a cut with a session file names the file and the real number", () => {
    expect(turnNoticePlainText(saved)).toBe(
      "[context] The context was full. The older messages were removed from the model's view " +
        "with no summary: the model now gets only the last 5 messages. " +
        "The full transcript is in the session file abc.jsonl.",
    )
    expect(renderTurnNotice(saved)).toContain("only the last 5 messages")
  })

  test("a cut with no session file says that the messages are not saved, and names no file", () => {
    const text = turnNoticePlainText(memory)
    expect(text).toContain("only the last message.")
    expect(text).toContain("the older messages are not saved")
    expect(text).not.toContain(".jsonl")
  })

  test("a failed automatic summary: the history did not change, and the TUI names /compact tail", () => {
    const failed = {
      kind: "compaction_failed",
      severity: "warn",
      category: "incomplete_summary",
      type: "max_tokens",
    } as const
    expect(turnNoticePlainText(failed)).toContain("(max_tokens). The history did not change")
    expect(renderTurnNotice(failed)).toContain("/compact tail")
  })
})
