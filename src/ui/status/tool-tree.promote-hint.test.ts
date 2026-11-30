/**
 * The faint promote hint of the live tool tree (`· ctrl+x background`): the
 * room priority, the fixed column in a tree, and the rows that never show it.
 */

import { describe, expect, it } from "bun:test"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { TOOL_PRESENTATION } from "../../plugins-ui/tool-presentation.ts"
import { ansiStyle } from "../../terminal-kit/ansi.ts"
import type { Spinner } from "../spinner/index.ts"
import { LiveAreaStatusController } from "./live-area-controller.ts"
import { ToolCallTracker } from "./tool-calls.ts"
import { MIN_TARGET_CELLS_FOR_HINT, renderToolTree } from "./tool-tree.ts"

const T0 = 1_000_000_000_000
const CWD = "/work/proj"
const FULL = " · ctrl+x background"
const SHORT = " · ctrl+x bg"
const LONG_COMMAND = `cd pkg && bun test --reporter=promote ${"--coverage ".repeat(16)}src/long.test.ts`

interface Rig {
  tracker: ToolCallTracker
  clock: { now: number }
  /** Start a running call. `promotable` sets the flag the host sets later. */
  add(id: string, name: string, input: Record<string, unknown>, promotable?: boolean): void
  render(opts?: {
    columns?: number
    paused?: boolean
    label?: string | null
    noLabel?: boolean
  }): string[]
  plain(opts?: { columns?: number; paused?: boolean; label?: string | null }): string[]
}

function rig(cap?: number): Rig {
  const clock = { now: T0 }
  const tracker = new ToolCallTracker({ now: () => clock.now })
  tracker.setConcurrencyCap(cap)
  const render: Rig["render"] = (opts = {}) =>
    renderToolTree({
      snapshot: tracker.snapshot(),
      now: clock.now,
      columns: opts.columns ?? 120,
      rows: 50,
      ...(opts.paused ? { paused: true } : {}),
      fade: false,
      presentation: TOOL_PRESENTATION,
      cwd: CWD,
      ...(opts.noLabel ? {} : { promoteLabel: opts.label === undefined ? "ctrl+x" : opts.label }),
    })
  return {
    tracker,
    clock,
    add: (id, name, input, promotable = false) => {
      tracker.queue(id, name, input)
      tracker.start(id, name, input, true)
      const call = tracker.openCalls().find((open) => open.id === id)
      if (call && promotable) call.promotable = true
    },
    render,
    plain: (opts) => render(opts).map(stripAnsi),
  }
}

/** The target text of a single Bash row: between the name and the time. */
function bashTarget(row: string): string {
  const match = /^[●○] Running » Bash {2}(.*?) · \d+s \/ 2m/.exec(row)
  return match?.[1] ?? ""
}

describe("promote hint, one call", () => {
  it("shows the full hint after the time on a wide row, in dim", () => {
    const r = rig()
    r.add("a", "Bash", { command: "npm test" }, true)
    r.clock.now += 14_000
    const [raw] = r.render()
    expect(stripAnsi(raw ?? "")).toMatch(
      /^[●○] Running » Bash {2}npm test · 14s \/ 2m · ctrl\+x background$/,
    )
    expect(raw?.endsWith(ansiStyle.dim(FULL))).toBe(true)
  })

  it("keeps the full hint at 80 columns and cuts a long target in the middle", () => {
    const r = rig()
    r.add("a", "Bash", { command: LONG_COMMAND }, true)
    r.clock.now += 14_000
    const [row] = r.plain({ columns: 80 })
    expect(row?.endsWith(` · 14s / 2m${FULL}`)).toBe(true)
    expect(row).toContain("…")
    expect(displayWidth(row ?? "")).toBeLessThanOrEqual(79)
    const target = bashTarget(row ?? "")
    expect(displayWidth(target)).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
    expect(target.startsWith("cd pkg && bun")).toBe(true)
    expect(target.endsWith("long.test.ts")).toBe(true)
  })

  it("gives the target 20 cells before the full hint, so a narrower row gets the short hint", () => {
    const r = rig()
    r.add("a", "Bash", { command: LONG_COMMAND }, true)
    r.clock.now += 14_000
    // 70 columns: head 16 + time 11 + 2 + 20 cells + 20 for the full hint = 69.
    const wide = r.plain({ columns: 70 })[0] ?? ""
    expect(wide.endsWith(FULL)).toBe(true)
    expect(displayWidth(bashTarget(wide))).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
    // 69 columns: the full hint would cut the target below 20 cells.
    const narrow = r.plain({ columns: 69 })[0] ?? ""
    expect(narrow.endsWith(` · 14s / 2m${SHORT}`)).toBe(true)
    expect(displayWidth(bashTarget(narrow))).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
    expect(displayWidth(narrow)).toBeLessThanOrEqual(68)
  })

  it("shows the short hint at 80 columns when the head and time leave less room", () => {
    const r = rig()
    const name = "mcp__github__list_prs"
    r.add("a", name, { query: LONG_COMMAND }, true)
    r.clock.now += 14_000
    const [row] = r.plain({ columns: 80 })
    expect(row?.endsWith(` · 14s${SHORT}`)).toBe(true)
    expect(row).toContain("…")
    expect(displayWidth(row ?? "")).toBeLessThanOrEqual(79)
    const target = / {2}(.*?) · 14s/.exec(row ?? "")?.[1] ?? ""
    expect(displayWidth(target)).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
  })

  it("drops the hint when the row has no room for the head, time, 20 cells and the short hint", () => {
    const r = rig()
    r.add("a", "Bash", { command: LONG_COMMAND }, true)
    r.clock.now += 14_000
    // 62 columns is the smallest width with the short hint (61 cells).
    expect(r.plain({ columns: 62 })[0]?.endsWith(` · 14s / 2m${SHORT}`)).toBe(true)
    for (const columns of [61, 50, 40]) {
      const [row] = r.plain({ columns })
      expect(row).not.toContain("ctrl+x")
      expect(row?.endsWith(" · 14s / 2m")).toBe(true)
    }
    // Too narrow for the target and the limit: the row has no hint either.
    expect(r.plain({ columns: 20 })[0]).toBe("○ Running » Bash · 14s")
  })

  it("keeps a cut target AND the hint for a 200-char command at 120 and 80 columns", () => {
    const command = `${"a".repeat(60)} ${"b".repeat(60)} ${"c".repeat(60)} ${"d".repeat(17)}`
    expect(command.length).toBe(200)
    const r = rig()
    r.add("a", "Bash", { command }, true)
    r.clock.now += 14_000
    for (const columns of [120, 80]) {
      const [row] = r.plain({ columns })
      expect(row).toContain("…")
      expect(row?.endsWith(FULL) || row?.endsWith(SHORT)).toBe(true)
      expect(displayWidth(row ?? "")).toBeLessThanOrEqual(columns - 1)
      expect(displayWidth(bashTarget(row ?? ""))).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
    }
  })

  it("keeps a short target whole and the hint after the time", () => {
    const r = rig()
    r.add("a", "Read", { file_path: `${CWD}/src/a.ts` }, true)
    r.clock.now += 5000
    const [row] = r.plain({ columns: 100 })
    expect(row).toMatch(/^[●○] Running • Read {2}src\/a\.ts · 5s · ctrl\+x background$/)
  })

  it("shows no hint on a call that is not promotable", () => {
    const r = rig()
    r.add("a", "Write", { file_path: `${CWD}/src/x.ts` })
    r.clock.now += 1000
    expect(r.plain()[0]).toMatch(/^[●○] Running ✚ Write {2}src\/x\.ts · 1s$/)
  })

  it("shows no hint on a call that waits for approval (the host leaves `promotable` unset)", () => {
    const r = rig()
    r.add("a", "Bash", { command: "npm test" }, false)
    r.clock.now += 14_000
    expect(r.plain()[0]).toMatch(/^[●○] Running » Bash {2}npm test · 14s \/ 2m$/)
  })

  it("shows no hint while the tree is paused", () => {
    const r = rig()
    r.add("a", "Bash", { command: "npm test" }, true)
    r.clock.now += 14_000
    const [row] = r.plain({ paused: true })
    expect(row).toStartWith("○ Paused » Bash")
    expect(row).not.toContain("ctrl+x")
  })

  it("follows the key label: ctrl+y changes the text", () => {
    const r = rig()
    r.add("a", "Bash", { command: LONG_COMMAND }, true)
    r.clock.now += 14_000
    expect(r.plain({ label: "ctrl+y" })[0]?.endsWith(" · ctrl+y background")).toBe(true)
    expect(r.plain({ label: "ctrl+y", columns: 69 })[0]?.endsWith(" · ctrl+y bg")).toBe(true)
  })

  it("hides the hint with an empty, null or missing label", () => {
    const r = rig()
    r.add("a", "Bash", { command: "npm test" }, true)
    r.clock.now += 14_000
    const base = "Running » Bash  npm test · 14s / 2m"
    for (const label of ["", null]) {
      expect(r.plain({ label })[0]).toMatch(new RegExp(`^[●○] ${base}$`))
    }
    expect(r.render({ noLabel: true })).toEqual(r.render({ label: null }))
  })
})

describe("promote hint, tree", () => {
  /** Two promotable Bash and Grep calls and one Write, as in the design mockup. */
  function mockup(): Rig {
    const r = rig()
    r.add("a", "Bash", { command: "npm test" }, true)
    r.clock.now += 4000
    r.add("b", "Grep", { pattern: "TODO", path: CWD }, true)
    r.add("c", "Write", { file_path: `${CWD}/src/x.ts` })
    r.clock.now += 18_000
    return r
  }

  it("shows the hint on promotable rows only, in a fixed right column", () => {
    const rows = mockup().plain({ columns: 80 })
    expect(rows[0]).toMatch(/^[●○] Running 3 tools · 22s$/)
    expect(rows[1]).toMatch(/^├ [●○] » Bash {3}npm test +22s \/ 2m · ctrl\+x background$/)
    expect(rows[2]).toMatch(/^├ [●○] ⌕ Grep {3}"TODO" in \. +18s · ctrl\+x background$/)
    expect(rows[3]).toMatch(/^╰ [●○] ✚ Write {2}src\/x\.ts +18s$/)
    expect(rows[3]).not.toContain("ctrl+x")
  })

  it("keeps the times aligned: every time ends at the same column", () => {
    const rows = mockup().plain({ columns: 80 })
    const ends = [
      [rows[1], "22s / 2m"],
      [rows[2], "18s"],
      [rows[3], "18s"],
    ].map(([row, time]) => (row ?? "").lastIndexOf(time ?? "") + (time ?? "").length)
    expect(new Set(ends).size).toBe(1)
    // The hint starts right after that column on the promotable rows.
    expect(rows[1]?.slice(ends[0])).toBe(FULL)
    expect(rows[2]?.slice(ends[0])).toBe(FULL)
    expect(rows[3]?.slice(ends[0])).toBe("")
    // The hint ends at the row budget.
    expect(displayWidth(rows[1] ?? "")).toBe(79)
    expect(displayWidth(rows[2] ?? "")).toBe(79)
  })

  it("uses the same form on every row: short for all when one row has no room for the full hint", () => {
    const r = rig()
    r.add("a", "Bash", { command: LONG_COMMAND }, true)
    r.clock.now += 4000
    r.add("b", "Grep", { pattern: "TODO", path: CWD }, true)
    r.clock.now += 18_000
    // Bash row: prefix 12, time 8 + 2. Full hint needs 12 + 10 + 20 + 20 = 62 <= 79.
    const roomy = r.plain({ columns: 80 })
    expect(roomy[1]?.endsWith(FULL)).toBe(true)
    expect(roomy[2]?.endsWith(FULL)).toBe(true)
    // At 62 columns (budget 61) the full hint leaves the Bash target 19 cells.
    const tight = r.plain({ columns: 62 })
    expect(tight[1]?.endsWith(SHORT)).toBe(true)
    expect(tight[2]?.endsWith(SHORT)).toBe(true)
    for (const row of tight.slice(1)) expect(displayWidth(row)).toBe(61)
  })

  it("keeps a cut target and the hint for a 200-char command at 120 and 80 columns", () => {
    const command = `${"a".repeat(60)} ${"b".repeat(60)} ${"c".repeat(60)} ${"d".repeat(17)}`
    const r = rig()
    r.add("a", "Bash", { command }, true)
    r.add("b", "Write", { file_path: `${CWD}/src/x.ts` })
    r.clock.now += 14_000
    for (const columns of [120, 80]) {
      const [, bash, write] = r.plain({ columns })
      expect(bash).toContain("…")
      expect(bash?.endsWith(FULL)).toBe(true)
      expect(displayWidth(bash ?? "")).toBeLessThanOrEqual(columns - 1)
      const target = /Bash {3}(.*?) +14s \/ 2m/.exec(bash ?? "")?.[1] ?? ""
      expect(displayWidth(target)).toBeGreaterThanOrEqual(MIN_TARGET_CELLS_FOR_HINT)
      expect(write).not.toContain("ctrl+x")
    }
  })

  it("drops the hint column when a promotable row has no room, and rows are as before", () => {
    const r = mockup()
    for (const columns of [30, 36]) {
      const rows = r.plain({ columns })
      expect(rows.join("\n")).not.toContain("ctrl+x")
      expect(rows).toEqual(r.plain({ columns, label: null }))
    }
  })

  it("shows no hint on rows while paused, in the queue, or waiting for approval", () => {
    const r = rig(2)
    r.tracker.queue("a", "Bash", { command: "npm test" })
    r.tracker.queue("b", "Bash", { command: "bun run build" })
    r.tracker.queue("c", "Bash", { command: "bun run lint" })
    r.tracker.start("a", "Bash", { command: "npm test" }, true)
    r.tracker.start("b", "Bash", { command: "bun run build" }, true)
    const calls = r.tracker.openCalls()
    // a runs and is promotable. b waits for approval (flag unset). c is queued but flagged.
    for (const call of calls) if (call.id !== "b") call.promotable = true
    r.clock.now += 14_000
    const rows = r.plain({ columns: 90 })
    expect(rows[1]).toContain("npm test")
    expect(rows[1]?.endsWith(FULL)).toBe(true)
    expect(rows[2]).toContain("bun run build")
    expect(rows[2]).not.toContain("ctrl+x")
    expect(rows[3]).toStartWith("╰ ◌")
    expect(rows[3]).not.toContain("ctrl+x")
    const paused = r.plain({ columns: 90, paused: true })
    expect(paused.join("\n")).not.toContain("ctrl+x")
  })

  it("follows the key label and hides it with an empty label", () => {
    const r = mockup()
    const custom = r.plain({ columns: 80, label: "ctrl+y" })
    expect(custom[1]?.endsWith(" · ctrl+y background")).toBe(true)
    expect(custom[2]?.endsWith(" · ctrl+y background")).toBe(true)
    expect(custom.join("\n")).not.toContain("ctrl+x")
    expect(r.plain({ columns: 80, label: "" }).join("\n")).not.toContain("ctrl+")
  })

  it("draws the hint in dim", () => {
    const rows = mockup().render({ columns: 80 })
    expect(rows[1]?.endsWith(ansiStyle.dim(FULL))).toBe(true)
    expect(rows[2]?.endsWith(ansiStyle.dim(FULL))).toBe(true)
  })
})

describe("rows without a promotable flag", () => {
  it("render the same with a key label as without one", () => {
    const r = rig(2)
    r.add("a", "Bash", { command: "npm test" })
    r.clock.now += 3000
    r.add("b", "Fetch", { url: "https://a.com" })
    r.add("c", "Read", { file_path: `${CWD}/src/x.ts` })
    for (const columns of [120, 80, 50, 30]) {
      expect(r.render({ columns })).toEqual(r.render({ columns, noLabel: true }))
    }
    expect(r.render({ columns: 80, paused: true })).toEqual(
      r.render({ columns: 80, paused: true, noLabel: true }),
    )
  })

  it("keep the existing single and tree frames", () => {
    const one = rig()
    one.add("a", "Bash", { command: "npm test" })
    one.clock.now += 14_000
    expect(one.plain({ columns: 100 })[0]).toMatch(/^[●○] Running » Bash {2}npm test · 14s \/ 2m$/)
    const tree = rig()
    tree.add("a", "Fetch", { url: "https://www.npr.org/sections/news/" })
    tree.add("b", "Fetch", { url: "https://aljazeera.com" })
    tree.add("c", "Read", { file_path: `${CWD}/src/sdk/tool-calls.ts` })
    tree.clock.now += 12_000
    expect(tree.plain({ columns: 100 })).toEqual([
      "● Running 3 tools · 12s",
      "├ ○ ⤓ Fetch  npr.org/sections/news",
      "├ ● ⤓ Fetch  aljazeera.com",
      "╰ ○ • Read   src/sdk/tool-calls.ts",
    ])
  })
})

describe("LiveAreaStatusController promoteLabel option", () => {
  const fakeSpinner: Spinner = {
    willShow: () => undefined,
    didShow: () => undefined,
    willDisappear: () => undefined,
    didDisappear: () => undefined,
    render: () => ({ glyph: "*" }),
  }

  function lastRow(promoteLabel?: string | null): string {
    const clock = { now: T0 }
    const statuses: Array<string | readonly string[] | null> = []
    const tracker = new ToolCallTracker({ now: () => clock.now })
    const ctrl = new LiveAreaStatusController(
      new StatusBus(),
      { setStatus: (text) => void statuses.push(text) },
      {
        spinner: fakeSpinner,
        maxFps: 0,
        now: () => clock.now,
        toolTree: {
          tracker,
          presentation: TOOL_PRESENTATION,
          cwd: CWD,
          columns: () => 100,
          rows: () => 50,
          fade: false,
          ...(promoteLabel === undefined ? {} : { promoteLabel }),
        },
      },
    )
    ctrl.start()
    tracker.queue("a", "Bash", { command: "npm test" })
    tracker.start("a", "Bash", { command: "npm test" }, false)
    const call = tracker.openCalls()[0]
    if (call) call.promotable = true
    clock.now += 14_000
    ctrl.pauseForOverlay(null)
    ctrl.resumeFromOverlay()
    const last = statuses.at(-1)
    return stripAnsi(typeof last === "string" ? last : (last?.join("\n") ?? ""))
  }

  it("shows no hint by default, and the hint when the label is set", () => {
    expect(lastRow()).not.toContain("ctrl+x")
    expect(lastRow(null)).not.toContain("ctrl+x")
    expect(lastRow("ctrl+x")).toEndWith(` · 14s / 2m${FULL}`)
    expect(lastRow("ctrl+y")).toEndWith(" · ctrl+y background")
  })
})
