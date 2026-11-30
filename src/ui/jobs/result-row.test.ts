/**
 * Tests for the one-line job result row: every status, the dim style and
 * the fit at wide, 80 and narrow widths.
 */
import { describe, expect, it } from "bun:test"

import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { fits, job, plain, WIDTHS } from "./jobs.fixtures.ts"
import { describeOutcome, renderResultRow } from "./result-row.ts"
import type { JobStatus } from "./types.ts"

const failed = job({
  id: "j8",
  status: "failed",
  elapsedMs: 93_000,
  detail: "exit 1",
  delivered: true,
})

describe("describeOutcome", () => {
  it("puts the detail in parentheses", () => {
    expect(describeOutcome({ status: "failed", detail: "exit 1" })).toBe("failed (exit 1)")
  })

  it("uses the bare status word with no detail", () => {
    expect(describeOutcome({ status: "done" })).toBe("done")
    expect(describeOutcome({ status: "stopped" })).toBe("stopped")
    expect(describeOutcome({ status: "timedout" })).toBe("timed out")
  })

  it("explains a lost job", () => {
    expect(describeOutcome({ status: "lost" })).toBe("lost (harness stopped)")
    expect(describeOutcome({ status: "lost", detail: "process gone" })).toBe("lost (process gone)")
  })
})

describe("renderResultRow", () => {
  it("matches the design row for a failed job", () => {
    expect(plain(renderResultRow({ job: failed, columns: 120 }))).toBe(
      "◆ job j8 Bash npm test · failed (exit 1) · 1m33s · result sent to the agent",
    )
  })

  it("is one dim line that does not start with the prompt glyph", () => {
    const row = renderResultRow({
      job: { ...failed, status: "done", detail: undefined },
      columns: 120,
    })
    expect(row.startsWith(ANSI_CODES.DIM)).toBe(true)
    expect(row).not.toContain("\n")
    expect(plain(row).startsWith("❯")).toBe(false)
    expect(plain(row).startsWith("◆ job j8")).toBe(true)
  })

  it("shows the bad outcome in dim red and the rest dim", () => {
    const row = renderResultRow({ job: failed, columns: 120 })
    expect(row).toContain(`${ANSI_CODES.DIM_RED}failed (exit 1)`)
  })

  it.each<[JobStatus, string]>([
    ["done", "◆ job j8 Bash npm test · done · 1m33s · result sent to the agent"],
    ["failed", "◆ job j8 Bash npm test · failed · 1m33s · result sent to the agent"],
    ["timedout", "◆ job j8 Bash npm test · timed out · 1m33s · result sent to the agent"],
    ["stopped", "◆ job j8 Bash npm test · stopped · 1m33s · result sent to the agent"],
    ["lost", "◆ job j8 Bash npm test · lost (harness stopped) · result sent to the agent"],
  ])("renders the %s status", (status, expected) => {
    const row = renderResultRow({
      job: job({ id: "j8", status, elapsedMs: 93_000, delivered: true }),
      columns: 140,
    })
    expect(plain(row)).toBe(expected)
  })

  it("says when the result waits for the next message", () => {
    const row = renderResultRow({ job: { ...failed, delivered: false }, columns: 140 })
    expect(plain(row)).toBe(
      "◆ job j8 Bash npm test · failed (exit 1) · 1m33s · result waits for your next message",
    )
  })

  it("drops the tail at 80 columns for a long title and keeps the outcome", () => {
    const long = {
      ...failed,
      title: "bun test --coverage --timeout 60000 src/ui/jobs src/ui/status",
    }
    const row = plain(renderResultRow({ job: long, columns: 80 }))
    expect(row).toContain("failed (exit 1) · 1m33s")
    expect(row).toContain("…")
    expect(fits(row, 80)).toBe(true)
  })

  it("cuts the title with an ellipsis before it drops the outcome", () => {
    const row = plain(renderResultRow({ job: failed, columns: 56 }))
    expect(row).toBe("◆ job j8 Bash npm test · failed (exit 1) · 1m33s · sent")
  })

  it("keeps the id and the outcome in a very narrow row", () => {
    const row = plain(renderResultRow({ job: failed, columns: 30 }))
    expect(row).toBe("◆ job j8 · failed (exit 1)")
  })

  it("cuts the last form with an ellipsis when nothing else fits", () => {
    const row = plain(renderResultRow({ job: failed, columns: 14 }))
    expect(row.endsWith("…")).toBe(true)
    expect(fits(row, 14)).toBe(true)
  })

  it("keeps a long tool name short", () => {
    const row = plain(
      renderResultRow({
        job: { ...failed, tool: "mcp__server__a_very_long_tool_name" },
        columns: 140,
      }),
    )
    expect(row).toContain("mcp__server__…")
  })

  it("removes control characters from the title", () => {
    const row = renderResultRow({ job: { ...failed, title: "a\nb\x1b[31mc" }, columns: 140 })
    expect(row).not.toContain("\n")
    expect(plain(row)).toContain("a bc")
  })

  it("renders a job with an empty title", () => {
    const row = plain(renderResultRow({ job: { ...failed, title: "" }, columns: 140 }))
    expect(row).toBe("◆ job j8 Bash · failed (exit 1) · 1m33s · result sent to the agent")
  })

  it.each(WIDTHS)("never exceeds the width at %i columns", (columns) => {
    const statuses: JobStatus[] = ["done", "failed", "timedout", "stopped", "lost"]
    for (const status of statuses) {
      for (const delivered of [true, false]) {
        const row = renderResultRow({
          job: { ...failed, status, delivered, title: "x".repeat(300) },
          columns,
        })
        expect(fits(row, columns)).toBe(true)
      }
    }
  })
})
