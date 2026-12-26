import { describe, expect, it } from "bun:test"

import { renderTurnNotice } from "./turn-notice.ts"

/**
 * Host-side rendering for {@link TurnNotice} values. The core detects each
 * out-of-band condition and hands the semantic value to the host; this
 * module paints it. These assertions live under `src/host/` (not next to
 * the core seam test) because a core test file must not import the host
 * tree : that would trip the core→host import ratchet. Host files are
 * blessed for host imports, so the presentation assertions belong here.
 *
 * The core-side seam (detect + dispatch + style-free fallback) is pinned
 * in `src/agent.turn-notice-hook.test.ts`.
 */
describe("renderTurnNotice (TUI treatment per kind)", () => {
  it("paints a red REFUSAL banner with ANSI, category, and message", () => {
    const banner = renderTurnNotice({
      kind: "refusal",
      severity: "error",
      category: "policy_violation",
      message: "flagged content",
    })
    expect(banner).toContain("REFUSAL")
    expect(banner).toContain("(policy_violation)")
    expect(banner).toContain("flagged content")
    expect(banner).toContain("incomplete")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting presence of SGR
    expect(banner).toMatch(/\x1b\[/)
  })

  it("uses the CONTENT FILTER label for content_filter", () => {
    const banner = renderTurnNotice({
      kind: "content_filter",
      severity: "error",
      category: null,
      message: null,
    })
    expect(banner).toContain("CONTENT FILTER")
  })

  it("renders a yellow bang line for max_tokens_continuing", () => {
    const line = renderTurnNotice({
      kind: "max_tokens_continuing",
      severity: "warn",
      attempt: 2,
      cap: 5,
    })
    expect(line).toContain("auto-continuing (2/5)")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting presence of SGR
    expect(line).toMatch(/\x1b\[/)
  })

  it("shows both output limits for a shared context", () => {
    const line = renderTurnNotice({
      kind: "output_budget_reduced",
      severity: "warn",
      modelMax: 8192,
      maxTokens: 2048,
    })
    expect(line).toContain("8192 to 2048")
  })

  it("explains rejected tool input with or without a known limit", () => {
    const notice = { kind: "max_tokens_tool_rejected", severity: "warn" } as const
    const line = renderTurnNotice({ ...notice, maxTokens: 2048 })
    expect(line).toContain("2048")
    expect(line).toContain("Tool input may be truncated")
    expect(line).toContain("No tools ran")
    expect(renderTurnNotice(notice)).not.toContain("undefined")
  })

  it("renders the salvaged and capped max_tokens variants", () => {
    expect(renderTurnNotice({ kind: "max_tokens_salvaged", severity: "warn" })).toContain(
      "salvaged",
    )
    expect(renderTurnNotice({ kind: "max_tokens_capped", severity: "warn", cap: 5 })).toContain(
      "5 times in a row",
    )
  })

  it("renders stream_interrupted_salvaged with complete-tool count", () => {
    const line = renderTurnNotice({
      kind: "stream_interrupted_salvaged",
      severity: "warn",
      completedToolCalls: 2,
    })
    expect(line).toContain("2 complete tool")
    expect(line).toContain("will not replay")
  })

  it("renders stream_interrupted_continuing and capped variants", () => {
    expect(
      renderTurnNotice({
        kind: "stream_interrupted_continuing",
        severity: "warn",
        attempt: 1,
        cap: 1,
      }),
    ).toContain("auto-continuing from local state (1/1)")
    expect(
      renderTurnNotice({ kind: "stream_interrupted_capped", severity: "warn", cap: 1 }),
    ).toContain("1 times in a row")
  })

  it("renders the refused tool call notices", () => {
    const reason = "undeclared_parameter"
    const next = renderTurnNotice({
      kind: "tool_calls_not_run_continuing",
      severity: "warn",
      reason,
      attempt: 1,
      cap: 1,
    })
    expect(next).toContain("(undeclared_parameter). No tool ran. Continuing automatically (1/1).")
    const stopped = (attempts: number) =>
      renderTurnNotice({ kind: "tool_calls_not_run_stopped", severity: "warn", reason, attempts })
    expect(stopped(1)).toContain("of this reply again (undeclared_parameter)")
    expect(stopped(1)).toContain("the agent stopped")
    expect(stopped(0)).not.toContain("again")
  })

  it("renders a dim marker for model_adopted, with and without an effort reset", () => {
    const plain = renderTurnNotice({
      kind: "model_adopted",
      severity: "info",
      from: "model-a",
      to: "model-b",
      effortReset: false,
      effortFrom: null,
    })
    expect(plain).toContain('"model-b"')
    expect(plain).toContain('"model-a"')
    expect(plain).not.toContain("effort reset")

    const withReset = renderTurnNotice({
      kind: "model_adopted",
      severity: "info",
      from: "model-a",
      to: "model-b",
      effortReset: true,
      effortFrom: "high",
    })
    expect(withReset).toContain('effort reset from "high"')
  })

  it("a target switch names each changed value, and a credential-only switch has no model text", () => {
    const from = { credentialName: "full", providerId: "alpha", model: "model-a", effort: "high" }
    const line = renderTurnNotice({
      kind: "model_adopted",
      severity: "info",
      from: "model-a",
      to: "model-a",
      effortReset: false,
      effortFrom: null,
      fromTarget: from,
      toTarget: { ...from, credentialName: "second" },
    })
    expect(line).toContain('Changed credential to "second" (was "full")')
    expect(line).not.toContain("Adopted model")
    expect(line).not.toContain("model-a")
  })

  it("renders a warn marker for model_adopt_failed", () => {
    const line = renderTurnNotice({
      kind: "model_adopt_failed",
      severity: "warn",
      model: "model-a",
      requested: "live-only",
      reason: 'unknown model "live-only"',
    })
    expect(line).toContain('"live-only"')
    expect(line).toContain('kept "model-a"')
  })

  it("renders a warn marker for stop_hook_capped with the cap", () => {
    const line = renderTurnNotice({ kind: "stop_hook_capped", severity: "warn", cap: 8 })
    expect(line).toContain("turn.willStop")
    expect(line).toContain("blocked the stop more than 8 times in a row. Ended the turn.")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting presence of SGR
    expect(line).toMatch(/\x1b\[/)
  })
})
