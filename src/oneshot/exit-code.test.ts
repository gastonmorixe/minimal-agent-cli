/**
 * The one decision about the exit code of a one-shot run.
 *
 * @module oneshot/exit-code.test
 */

import { describe, expect, it } from "bun:test"
import { TERMINAL_LESS_TAG } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import { oneShotExitCode } from "./exit-code.ts"
import type { TurnEnd } from "./result-line.ts"

const CASES: ReadonlyArray<readonly [name: string, end: TurnEnd, code: number]> = [
  ["no result", undefined, 0],
  ["completed", { outcome: "completed", stopReason: "end_turn" }, 0],
  ["completed, a refusal", { outcome: "completed", stopReason: "refusal" }, 0],
  ["completed, an unknown stop reason", { outcome: "completed", stopReason: "error" }, 0],
  ["completed, no stop reason", { outcome: "completed", stopReason: null }, 0],
  ["aborted", { outcome: "aborted" }, 0],
  ["truncated, the max_tokens cap", { outcome: "truncated", stopReason: "max_tokens" }, 0],
  [
    "truncated, a cut stream",
    { outcome: "truncated", stopReason: null, stopDetails: { type: TERMINAL_LESS_TAG } },
    1,
  ],
  [
    "truncated, a full context window",
    { outcome: "truncated", stopReason: "context_window_exceeded" },
    1,
  ],
  ["truncated, a paused turn", { outcome: "truncated", stopReason: "pause_turn" }, 1],
  [
    "truncated, an incomplete Responses reply",
    { outcome: "truncated", stopReason: "error", stopDetails: { type: "response_incomplete" } },
    1,
  ],
  ["failed", { outcome: "failed" }, 1],
  ["waiting", { outcome: "waiting" }, 1],
]

describe("oneShotExitCode", () => {
  for (const [name, end, code] of CASES) {
    it(`${name}: ${code}`, () => expect(oneShotExitCode(end)).toBe(code))
  }
})
