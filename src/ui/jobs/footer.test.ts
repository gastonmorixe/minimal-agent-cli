/**
 * Tests for the jobs footer widget and the hold line: order, the `+N`
 * rule for the oldest jobs, kept times, the dim style and the fit.
 */
import { describe, expect, it } from "bun:test"

import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { renderHoldLine, renderJobsFooter } from "./footer.ts"
import { fits, job, plain, WIDTHS } from "./jobs.fixtures.ts"

const two = [
  job({ id: "j7", tool: "Grep", title: "TODO", elapsedMs: 41_000 }),
  job({ id: "j8", tool: "Bash", title: "npm test", elapsedMs: 72_000 }),
]

describe("renderJobsFooter", () => {
  it("matches the design line, newest job first", () => {
    expect(plain(renderJobsFooter({ jobs: two, columns: 120 }) ?? "")).toBe(
      "jobs: j8 Bash npm test 1m12s · j7 Grep TODO 41s",
    )
  })

  it("is dim", () => {
    const line = renderJobsFooter({ jobs: two, columns: 120 }) ?? ""
    expect(line.startsWith(ANSI_CODES.DIM)).toBe(true)
    expect(line.endsWith(ANSI_CODES.DIM_CLOSE)).toBe(true)
  })

  it("returns null when no job is active", () => {
    expect(renderJobsFooter({ jobs: [], columns: 80 })).toBeNull()
    const finished = [job({ id: "j1", status: "done" }), job({ id: "j2", status: "failed" })]
    expect(renderJobsFooter({ jobs: finished, columns: 80 })).toBeNull()
  })

  it("ignores finished jobs in a mixed list", () => {
    const mixed = [job({ id: "j9", status: "done" }), ...two]
    expect(plain(renderJobsFooter({ jobs: mixed, columns: 120 }) ?? "")).toBe(
      "jobs: j8 Bash npm test 1m12s · j7 Grep TODO 41s",
    )
  })

  it("orders ids by number, not by text", () => {
    const jobs = [job({ id: "j9" }), job({ id: "j10" }), job({ id: "j2" })]
    const line = plain(renderJobsFooter({ jobs, columns: 200 }) ?? "")
    expect(line.indexOf("j10")).toBeLessThan(line.indexOf("j9"))
    expect(line.indexOf("j9")).toBeLessThan(line.indexOf("j2"))
  })

  it("shows a queued job with the word `queued` in place of a time", () => {
    const line = plain(
      renderJobsFooter({
        jobs: [job({ id: "j3", status: "queued", elapsedMs: 0 })],
        columns: 120,
      }) ?? "",
    )
    expect(line).toBe("jobs: j3 Bash npm test queued")
  })

  it("drops the oldest job first and counts it with +N", () => {
    const jobs = [
      job({ id: "j5", tool: "Bash", title: "npm test", elapsedMs: 72_000 }),
      job({ id: "j4", tool: "Grep", title: "TODO in src", elapsedMs: 41_000 }),
      job({ id: "j3", tool: "Fetch", title: "https://example.com", elapsedMs: 9000 }),
    ]
    const line = plain(renderJobsFooter({ jobs, columns: 60 }) ?? "")
    expect(line).toBe("jobs: j5 Bash npm test 1m12s · j4 Grep TODO in src 41s · +1")
    const narrower = plain(renderJobsFooter({ jobs, columns: 50 }) ?? "")
    expect(narrower).toBe("jobs: j5 Bash npm test 1m12s · +2")
  })

  it("keeps the time of every entry that it shows", () => {
    const jobs = Array.from({ length: 12 }, (_, i) =>
      job({ id: `j${i + 1}`, title: `task ${i + 1}`, elapsedMs: (i + 1) * 1000 }),
    )
    for (const columns of [200, 120, 80, 60, 40]) {
      const line = plain(renderJobsFooter({ jobs, columns }) ?? "")
      const shown = line
        .replace(/^jobs: /u, "")
        .split(" · ")
        .filter((part) => !part.startsWith("+"))
      for (const part of shown) expect(part).toMatch(/ \d+s$/u)
      const more = /\+(\d+)$/u.exec(line)
      const count = shown.length + (more ? Number(more[1]) : 0)
      expect(count).toBe(12)
    }
  })

  it("cuts the title of the only job to keep the id and the time", () => {
    const jobs = [job({ id: "j8", title: "cd packages/app && bun run build --watch --verbose" })]
    const line = plain(renderJobsFooter({ jobs, columns: 40 }) ?? "")
    expect(line.startsWith("jobs: j8 Bash ")).toBe(true)
    expect(line.endsWith("…  1m12s".replace("  ", " "))).toBe(true)
    expect(fits(line, 40)).toBe(true)
  })

  it("drops the tool name when the title has no room", () => {
    const line = plain(
      renderJobsFooter({ jobs: [job({ id: "j8", elapsedMs: 72_000 })], columns: 17 }) ?? "",
    )
    expect(line).toBe("jobs: j8 1m12s")
  })

  it("cuts the first form when even the bare entry is too wide", () => {
    const line = plain(
      renderJobsFooter({ jobs: [job({ id: "j8", elapsedMs: 72_000 })], columns: 12 }) ?? "",
    )
    expect(line).toBe("jobs: j8 1…")
    expect(fits(line, 12)).toBe(true)
  })

  it("counts the hidden jobs after a squeezed first entry", () => {
    const jobs = [job({ id: "j9" }), job({ id: "j8" }), job({ id: "j7" })]
    const line = plain(renderJobsFooter({ jobs, columns: 30 }) ?? "")
    expect(line).toBe("jobs: j9 Bash npm… 1m12s · +2")
  })

  it.each(WIDTHS)("never exceeds the width at %i columns", (columns) => {
    const jobs = Array.from({ length: 30 }, (_, i) =>
      job({ id: `j${i + 1}`, title: "a long title ".repeat(8), elapsedMs: 3_600_000 * (i + 1) }),
    )
    for (const subset of [jobs, jobs.slice(0, 1), jobs.slice(0, 2)]) {
      const line = renderJobsFooter({ jobs: subset, columns })
      expect(line).not.toBeNull()
      expect(fits(line ?? "", columns)).toBe(true)
    }
  })
})

describe("renderHoldLine", () => {
  it("matches the design line", () => {
    const line = renderHoldLine({ held: 3, runs: 4, tokens: 12_000, columns: 120 })
    expect(plain(line ?? "")).toBe(
      "3 job results wait for your next message · 4 runs, 12k tokens since your last input",
    )
  })

  it("is dim", () => {
    const line = renderHoldLine({ held: 3, runs: 4, tokens: 12_000, columns: 120 }) ?? ""
    expect(line.startsWith(ANSI_CODES.DIM)).toBe(true)
  })

  it("returns null when nothing is held", () => {
    expect(renderHoldLine({ held: 0, columns: 80 })).toBeNull()
    expect(renderHoldLine({ held: -2, columns: 80 })).toBeNull()
    expect(renderHoldLine({ held: Number.NaN, columns: 80 })).toBeNull()
  })

  it("uses the singular for one result and one run", () => {
    const line = renderHoldLine({ held: 1, runs: 1, tokens: 1, columns: 140 })
    expect(plain(line ?? "")).toBe(
      "1 job result waits for your next message · 1 run, 1 token since your last input",
    )
  })

  it("leaves out the counts when they are not known", () => {
    expect(plain(renderHoldLine({ held: 2, columns: 120 }) ?? "")).toBe(
      "2 job results wait for your next message",
    )
    expect(plain(renderHoldLine({ held: 2, runs: 3, columns: 120 }) ?? "")).toBe(
      "2 job results wait for your next message",
    )
  })

  it("drops the counts at 80 columns", () => {
    const line = plain(renderHoldLine({ held: 3, runs: 4, tokens: 12_000, columns: 80 }) ?? "")
    expect(line).toBe("3 job results wait for your next message")
  })

  it("shortens the line at a narrow width", () => {
    expect(plain(renderHoldLine({ held: 3, runs: 4, tokens: 12_000, columns: 30 }) ?? "")).toBe(
      "3 job results held",
    )
    expect(plain(renderHoldLine({ held: 3, runs: 4, tokens: 12_000, columns: 16 }) ?? "")).toBe(
      "3 held",
    )
    expect(plain(renderHoldLine({ held: 1, columns: 30 }) ?? "")).toBe("1 job result held")
  })

  it("cuts the shortest form when nothing fits", () => {
    const line = plain(renderHoldLine({ held: 120, columns: 5 }) ?? "")
    expect(line.endsWith("…")).toBe(true)
    expect(fits(line, 5)).toBe(true)
  })

  it.each(WIDTHS)("never exceeds the width at %i columns", (columns) => {
    const line = renderHoldLine({ held: 12, runs: 40, tokens: 1_234_567, columns })
    expect(fits(line ?? "", columns)).toBe(true)
  })
})
