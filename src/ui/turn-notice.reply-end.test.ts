import { expect, it } from "bun:test"
import type { TurnNotice } from "@minimal-agent/core/sdk/turn-notice"

import { turnNoticePlainText } from "../startup/turn-notice-text.ts"
import { renderTurnNotice } from "./turn-notice.ts"

it("shows an empty reply warning only before any tools run", () => {
  expect(renderTurnNotice({ kind: "reply_empty", severity: "warn", afterTools: false })).toContain(
    "The model ended its reply with no answer.",
  )
  expect(renderTurnNotice({ kind: "reply_empty", severity: "info", afterTools: true })).toBe("")
})

const CASES: readonly (readonly [TurnNotice, string])[] = [
  [
    { kind: "reply_incomplete", severity: "warn", reason: "context_window_exceeded", detail: null },
    "The context window of the model is full, so the reply is incomplete. Compact the history or start a new session.",
  ],
  [
    { kind: "reply_incomplete", severity: "warn", reason: "pause_turn", detail: null },
    "The provider paused the turn, so the reply is incomplete. Send a message to continue.",
  ],
  [
    { kind: "reply_incomplete", severity: "warn", reason: "response_incomplete", detail: "x_y" },
    "The provider ended the reply before it was complete (x_y).",
  ],
  [
    { kind: "reply_incomplete", severity: "warn", reason: "response_incomplete", detail: null },
    "The provider ended the reply before it was complete (no reason given).",
  ],
  [
    { kind: "stop_reason_unknown", severity: "warn", stopReason: "error" },
    'The provider ended the reply with an unknown stop reason ("error"). The reply is possibly incomplete.',
  ],
  [
    { kind: "stop_reason_unknown", severity: "warn", stopReason: null },
    "The provider ended the reply with no stop reason. The reply is possibly incomplete.",
  ],
]

it("the TUI and the plain text show the same words", () => {
  for (const [notice, text] of CASES) {
    expect(turnNoticePlainText(notice)).toEndWith(`] ${text}`)
    expect(Bun.stripANSI(renderTurnNotice(notice))).toBe(`\n  ! ${text}`)
  }
})
