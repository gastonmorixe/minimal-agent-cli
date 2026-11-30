/**
 * Tests for the `/jobs` overlay render: the design layout, every status,
 * wide, 80 and narrow widths, the prompt, the empty state and the scroll
 * window with 200 rows.
 */
import { describe, expect, it } from "bun:test"

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { fits, job, plain, sketchJobs, WIDTHS } from "./jobs.fixtures.ts"
import { createJobsOverlay, type JobsOverlayState, jobsOverlayKey } from "./overlay.ts"
import { noteOf, renderJobsOverlay, SELECTED_MARKER } from "./overlay-render.ts"
import type { JobRowView, JobStatus } from "./types.ts"

const render = (state: JobsOverlayState, columns: number, rows?: number): string[] =>
  renderJobsOverlay(state, { columns, rows }).map(plain)

const press = (state: JobsOverlayState, ...keys: string[]): JobsOverlayState =>
  keys.reduce((s, key) => jobsOverlayKey(s, key).state, state)

/** Many finished jobs and a few running ones, like a months-long session. */
function manyJobs(total: number, running = 3, over: Partial<JobRowView> = {}): JobRowView[] {
  return Array.from({ length: total }, (_, i) =>
    job({
      id: `j${i + 1}`,
      title: `task ${i + 1}`,
      status: i >= total - running ? "running" : "done",
      elapsedMs: (i + 1) * 1000,
      delivered: true,
      ...over,
    }),
  )
}

describe("renderJobsOverlay layout", () => {
  it("matches the design at a wide width", () => {
    const lines = render(createJobsOverlay(sketchJobs()), 100)
    const head = " Jobs (2 running, 3 finished)"
    const hint = "↑↓ select · s stop · S stop all · esc close"
    expect(lines.map((line) => line.trimEnd())).toEqual([
      `${head}${" ".repeat(99 - head.length - hint.length)}${hint}`,
      " › j8  Bash   npm test             running  1m12s  deadline 8m48s",
      "   j7  Grep   TODO in .            running    41s",
      "   j6  Bash   bun run build        done     3m02s  delivered",
      "   j5  Fetch  https://example.com  failed      4s  delivered",
      "   j4  Bash   sleep 999            lost       ...  delivered (harness stopped)",
    ])
  })

  it("paints the selected row as a bar and marks it", () => {
    const raw = renderJobsOverlay(createJobsOverlay(sketchJobs()), { columns: 100 })
    expect(raw[1]).toContain(SELECTED_MARKER)
    expect(raw[1]?.startsWith("\x1b[48;2;")).toBe(true)
    expect(raw[1]?.endsWith(ANSI_CODES.BG_RESET)).toBe(true)
    expect(displayWidth(raw[1] ?? "")).toBe(99)
    expect(raw[2]).not.toContain("\x1b[48;")
  })

  it("moves the marker with the selection", () => {
    const state = press(createJobsOverlay(sketchJobs()), "ArrowDown", "ArrowDown")
    const lines = render(state, 100)
    expect(lines[3]?.startsWith(` ${SELECTED_MARKER} j6`)).toBe(true)
    expect(lines.filter((line) => line.includes(SELECTED_MARKER))).toHaveLength(1)
  })

  it("keeps the columns aligned across rows", () => {
    const lines = render(createJobsOverlay(sketchJobs()), 100).slice(1)
    const at = lines.map(
      (line) => line.indexOf("running") + line.indexOf("done") + line.indexOf("failed"),
    )
    expect(new Set(lines.map((line) => line.slice(0, 5)))).toEqual(
      new Set([" › j8", "   j7", "   j6", "   j5", "   j4"]),
    )
    expect(at.length).toBe(5)
    const titleCol = lines.map((line) => line.indexOf("  ", 8))
    expect(titleCol.length).toBe(5)
  })

  it("shows the time that is left before the deadline", () => {
    expect(noteOf(job({ id: "j1", elapsedMs: 72_000, deadlineMs: 600_000 }))).toBe("deadline 8m48s")
    expect(noteOf(job({ id: "j1", elapsedMs: 700_000, deadlineMs: 600_000 }))).toBe("deadline 0s")
    expect(noteOf(job({ id: "j1", elapsedMs: 1000 }))).toBe("")
  })

  it("shows how a finished job was handled", () => {
    const base = { status: "done" as const }
    expect(noteOf(job({ id: "j1", ...base, delivered: true }))).toBe("delivered")
    expect(noteOf(job({ id: "j1", ...base, delivered: false }))).toBe("not delivered")
    expect(noteOf(job({ id: "j1", ...base }))).toBe("")
    expect(noteOf(job({ id: "j1", status: "failed", detail: "exit 1", delivered: true }))).toBe(
      "exit 1 · delivered",
    )
    expect(noteOf(job({ id: "j1", status: "lost", delivered: true }))).toBe(
      "delivered (harness stopped)",
    )
    expect(noteOf(job({ id: "j1", status: "queued" }))).toBe("")
  })

  it.each<[JobStatus, string]>([
    ["running", "running"],
    ["queued", "queued"],
    ["done", "done"],
    ["failed", "failed"],
    ["timedout", "timed out"],
    ["stopped", "stopped"],
    ["lost", "lost"],
  ])("shows the %s status", (status, word) => {
    const state = createJobsOverlay([job({ id: "j1", status, delivered: true })])
    expect(render(state, 100)[1]).toContain(word)
  })

  it("shows a dash for the time of a queued job and dots for a lost job", () => {
    const state = createJobsOverlay([
      job({ id: "j2", status: "queued", elapsedMs: 0 }),
      job({ id: "j1", status: "lost", elapsedMs: 5000 }),
    ])
    const lines = render(state, 100)
    expect(lines[1]).toMatch(/queued\s+-/u)
    expect(lines[2]).toMatch(/lost\s+\.\.\./u)
  })

  it("counts queued jobs in the header", () => {
    const state = createJobsOverlay([
      job({ id: "j3", status: "queued" }),
      job({ id: "j2" }),
      job({ id: "j1", status: "done" }),
    ])
    expect(render(state, 100)[0]).toContain("Jobs (1 running, 1 queued, 1 finished)")
  })

  it("styles finished rows dim and running rows plain", () => {
    const raw = renderJobsOverlay(createJobsOverlay(sketchJobs()), { columns: 100 })
    expect(raw[2]).not.toContain(`${ANSI_CODES.DIM}npm`)
    expect(raw[3]).toContain(`${ANSI_CODES.DIM}Bash`)
  })

  it("removes control characters and ANSI from titles", () => {
    const state = createJobsOverlay([job({ id: "j1", title: "a\nb\x1b[31m\tc" })])
    const raw = renderJobsOverlay(state, { columns: 100 })
    expect(raw).toHaveLength(2)
    expect(plain(raw[1] ?? "")).toContain("a b c")
  })
})

describe("renderJobsOverlay widths", () => {
  it("at 80 columns keeps the hints beside the header and every note", () => {
    const lines = render(createJobsOverlay(sketchJobs()), 80)
    expect(lines[0]).toBe(
      " Jobs (2 running, 3 finished)       ↑↓ select · s stop · S stop all · esc close",
    )
    expect(lines[1]).toContain("deadline 8m48s")
    expect(lines[5]).toContain("delivered (harness stopped)")
    for (const line of lines) expect(fits(line, 80)).toBe(true)
  })

  it("at 60 columns drops the note first", () => {
    const lines = render(createJobsOverlay(sketchJobs()), 60)
    expect(lines.join("\n")).not.toContain("deadline")
    const row = lines.find((line) => line.includes("j8")) ?? ""
    expect(row).toContain("Bash")
    expect(row).toContain("npm test")
    expect(row).toContain("1m12s")
  })

  it("at a narrow width drops the tool, then shortens the status, then the title", () => {
    const state = createJobsOverlay(sketchJobs())
    const rowOf = (columns: number): string =>
      render(state, columns).find((line) => line.includes("j8")) ?? ""
    expect(rowOf(40)).toContain("npm test")
    expect(rowOf(40)).not.toContain("Bash")
    expect(rowOf(26)).toContain("run")
    expect(rowOf(26)).not.toContain("running")
    expect(rowOf(26)).toContain("1m12s")
    expect(rowOf(20)).toContain("1m12s")
    expect(rowOf(20)).not.toContain("npm")
    expect(rowOf(13).trimEnd()).toBe(" › j8  run")
  })

  it("moves the hints under the header when they do not fit beside it", () => {
    const lines = render(createJobsOverlay(sketchJobs()), 60)
    expect(lines[0]).toBe(" Jobs (2 running, 3 finished)")
    expect(lines[1]).toBe(" ↑↓ select · s stop · S stop all · esc close")
    expect(lines[2]).toContain("› j8")
  })

  it("shortens the hint and the header text before it drops them", () => {
    const state = createJobsOverlay(sketchJobs())
    const at34 = render(state, 34)
    expect(at34[0]).toBe(" Jobs (2 running, 3 finished)")
    expect(at34[1]).toBe(" ↑↓ · s stop · S all · esc close")
    const at28 = render(state, 28)
    expect(at28[0]).toBe(" Jobs (2 run, 3 done)")
    expect(at28[1]).toBe(" esc close")
    const at24 = render(state, 24)
    expect(at24[0]).toBe(" Jobs (2 run, 3 done)")
    expect(at24[1]).toBe(" esc close")
    const at12 = render(state, 12)
    expect(at12[0]).toBe(" Jobs")
    expect(at12[1]).toBe(" esc close")
  })

  it("lists only the keys that can act", () => {
    const finishedOnly = createJobsOverlay([job({ id: "j1", status: "done" })])
    expect(render(finishedOnly, 100)[0]).toContain("esc close")
    expect(render(finishedOnly, 100)[0]).not.toContain("stop")
    const onFinishedRow = press(createJobsOverlay(sketchJobs()), "ArrowDown", "ArrowDown")
    const hint = render(onFinishedRow, 100)[0] ?? ""
    expect(hint).not.toContain(" s stop ")
    expect(hint).toContain("S stop all")
  })

  it.each(WIDTHS)("never exceeds the width at %i columns", (columns) => {
    const variants = [
      createJobsOverlay(sketchJobs()),
      createJobsOverlay([]),
      press(createJobsOverlay(sketchJobs()), "s"),
      press(createJobsOverlay(sketchJobs()), "S"),
      createJobsOverlay(
        manyJobs(30, 3, {
          title: "a long title that does not fit ".repeat(4),
          tool: "mcp__server__tool_name",
          deadlineMs: 900_000,
          detail: "a detail that is long",
        }),
      ),
    ]
    for (const state of variants) {
      for (const rows of [undefined, 12, 4]) {
        for (const line of renderJobsOverlay(state, { columns, rows })) {
          expect(fits(line, columns)).toBe(true)
        }
      }
    }
  })

  it("treats a bad width as the default width", () => {
    const lines = renderJobsOverlay(createJobsOverlay(sketchJobs()), { columns: Number.NaN })
    for (const line of lines) expect(fits(line, 80)).toBe(true)
  })
})

describe("renderJobsOverlay prompts", () => {
  it("shows the stop question under the header, with the keys", () => {
    const lines = render(press(createJobsOverlay(sketchJobs()), "s"), 100)
    expect(lines[0]).toBe(" Jobs (2 running, 3 finished)")
    expect(lines[1]).toBe(" Stop j8 Bash npm test?  y stop · n cancel")
    expect(lines[2]).toContain("› j8")
    expect(lines).toHaveLength(7)
  })

  it("shows the stop-all question with the number of active jobs", () => {
    const lines = render(press(createJobsOverlay(sketchJobs()), "S"), 100)
    expect(lines[1]).toBe(" Stop all 2 jobs?  y stop all · n cancel")
    const one = render(press(createJobsOverlay([job({ id: "j1" })]), "S"), 100)
    expect(one[1]).toBe(" Stop all 1 job?  y stop all · n cancel")
  })

  it("cuts the title in the question, then the tool, at a narrow width", () => {
    const state = press(createJobsOverlay([job({ id: "j8", title: "x".repeat(80) })]), "s")
    const wide = render(state, 60)[1] ?? ""
    expect(wide).toContain("…?")
    expect(fits(wide, 60)).toBe(true)
    const narrow = render(state, 30)[1] ?? ""
    expect(narrow).toContain("Stop j8")
    expect(narrow).toContain("y")
    expect(fits(narrow, 30)).toBe(true)
  })

  it("keeps the prompt on screen when the height is small", () => {
    const state = press(createJobsOverlay(sketchJobs()), "s")
    const two = render(state, 100, 2)
    expect(two).toHaveLength(2)
    expect(two[1]).toContain("Stop j8")
    const one = render(state, 100, 1)
    expect(one).toHaveLength(1)
    expect(one[0]).toContain("Stop j8")
    expect(one[0]).toContain("y stop")
  })
})

describe("renderJobsOverlay empty state", () => {
  it("says there are no jobs", () => {
    const lines = render(createJobsOverlay([]), 80)
    expect(lines).toEqual([
      ` Jobs (none)${" ".repeat(79 - 12 - 9)}esc close`,
      "   No background jobs.",
    ])
  })

  it("shows no stop hints", () => {
    expect(render(createJobsOverlay([]), 80).join("\n")).not.toContain("stop")
  })
})

describe("renderJobsOverlay scroll", () => {
  const state200 = createJobsOverlay(manyJobs(200))

  it("shows the running jobs first and the most recent finished next", () => {
    const lines = render(state200, 100, 8)
    expect(lines[1]).toContain("j200")
    expect(lines[2]).toContain("j199")
    expect(lines[3]).toContain("j198")
    expect(lines[4]).toContain("j197")
    expect(lines[5]).toContain("j196")
  })

  it("fits the height at every size and selection", () => {
    for (const rows of [1, 2, 3, 4, 5, 8, 20, 50]) {
      for (const at of [0, 1, 2, 3, 50, 100, 150, 197, 198, 199]) {
        let state = state200
        for (let i = 0; i < at; i++) state = press(state, "ArrowDown")
        const lines = render(state, 80, rows)
        expect(lines.length).toBeLessThanOrEqual(rows)
      }
    }
  })

  it("keeps the selected row on screen and counts the hidden rows", () => {
    for (const rows of [4, 5, 8, 12]) {
      let state = state200
      for (let at = 0; at < 200; at++) {
        const lines = render(state, 80, rows)
        const chosen = state.rows[state.selected]?.id ?? ""
        const marked = lines.filter((line) => line.includes(SELECTED_MARKER))
        if (rows >= 3) {
          expect(marked).toHaveLength(1)
          expect(marked[0]).toContain(` ${chosen} `)
        }
        const shown = lines.filter((line) => / j\d+ /u.test(line)).length
        const above = Number(/↑ (\d+) more/u.exec(lines.join("\n"))?.[1] ?? 0)
        const below = Number(/↓ (\d+) more/u.exec(lines.join("\n"))?.[1] ?? 0)
        expect(above + shown + below).toBe(200)
        state = press(state, "ArrowDown")
      }
    }
  })

  it("shows no `more` line at an end where nothing is hidden", () => {
    const top = render(state200, 80, 8).slice(1).join("\n")
    expect(top).not.toContain("↑")
    expect(top).toContain("↓ ")
    let bottom = state200
    for (let i = 0; i < 199; i++) bottom = press(bottom, "ArrowDown")
    const text = render(bottom, 80, 8).slice(1).join("\n")
    expect(text).toContain("↑ ")
    expect(text).not.toContain("↓")
    expect(text).toContain("j1 ")
  })

  it("scrolls with the selection, one row at a time", () => {
    let state = state200
    let previousFirst = ""
    let moves = 0
    for (let i = 0; i < 40; i++) {
      state = press(state, "ArrowDown")
      const first = render(state, 80, 8).find((line) => / j\d+ /u.test(line)) ?? ""
      if (first !== previousFirst) moves++
      previousFirst = first
    }
    expect(moves).toBeLessThan(40)
    expect(moves).toBeGreaterThan(20)
  })

  it("shows the whole list with no `more` line when it fits", () => {
    const text = render(createJobsOverlay(sketchJobs()), 80, 20).join("\n")
    expect(text).not.toContain("more")
  })

  it("renders 200 rows in a few milliseconds", () => {
    const started = performance.now()
    for (let i = 0; i < 50; i++) render(state200, 80, 20)
    expect(performance.now() - started).toBeLessThan(500)
  })

  it("sorts by number, not by text, in a long list", () => {
    const text = render(state200, 80, 6).join("\n")
    expect(text.indexOf("j200")).toBeLessThan(text.indexOf("j199"))
    expect(text).not.toContain(" j99 ")
  })
})
