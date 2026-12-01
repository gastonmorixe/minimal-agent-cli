/**
 * Focus mode of the live tool tree (PROPOSAL 10.2): the `›` marker on the
 * focused row, the keys in the header, no promote hint, one row for each
 * running call (never the side-by-side row), and the tracker state.
 */

import { describe, expect, it } from "bun:test"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { TOOL_PRESENTATION } from "../../plugins-ui/tool-presentation.ts"
import { ToolCallTracker } from "./tool-calls.ts"
import { FOCUS_MARKER, renderToolTree } from "./tool-tree.ts"

const T0 = 1_000_000_000_000

function rig() {
  const clock = { now: T0 }
  const tracker = new ToolCallTracker({ now: () => clock.now })
  const start = (id: string, name: string, input: Record<string, unknown>) => {
    tracker.queue(id, name, input)
    tracker.start(id, name, input, true)
  }
  const plain = (rows = 50, paused = false) =>
    renderToolTree({
      snapshot: tracker.snapshot(),
      now: clock.now + 22_000,
      columns: 100,
      rows,
      ...(paused ? { paused: true } : {}),
      fade: false,
      presentation: TOOL_PRESENTATION,
      cwd: "/work",
      promoteLabel: "ctrl+x",
    }).map((line) => stripAnsi(line))
  return { tracker, start, plain }
}

describe("tracker focus state", () => {
  it("opens, moves and closes; an unknown id closes it", () => {
    const r = rig()
    r.start("a", "Bash", { command: "npm test" })
    r.start("b", "Grep", { pattern: "TODO" })
    let changes = 0
    r.tracker.subscribe(() => changes++)
    r.tracker.setFocus("a")
    expect(r.tracker.snapshot().focusId).toBe("a")
    r.tracker.setFocus("a")
    expect(changes).toBe(1)
    r.tracker.setFocus("zz")
    expect(r.tracker.focusId()).toBeNull()
    r.tracker.setFocus("b")
    r.tracker.end("b")
    expect(r.tracker.focusId()).toBeNull()
  })

  it("setPromotable flags only running calls and notifies on a change", () => {
    const r = rig()
    r.start("a", "Bash", { command: "x" })
    r.tracker.queue("q", "Read", {})
    let changes = 0
    r.tracker.subscribe(() => changes++)
    r.tracker.setPromotable(new Set(["a", "q"]))
    r.tracker.setPromotable(new Set(["a", "q"]))
    expect(changes).toBe(1)
    const [a, q] = r.tracker.openCalls()
    expect(a?.promotable).toBe(true)
    expect(q?.promotable === true).toBe(false)
  })
})

describe("focus mode render", () => {
  it("shows the marker on the focused row and the keys in the header, with no hint", () => {
    const r = rig()
    r.start("a", "Bash", { command: "npm test" })
    r.start("b", "Grep", { pattern: "TODO" })
    r.tracker.setPromotable(new Set(["a", "b"]))
    const before = r.plain()
    expect(before.some((line) => line.includes("· ctrl+x b"))).toBe(true)
    r.tracker.setFocus("b")
    const rows = r.plain()
    expect(rows[0]).toContain("Running 2 tools")
    expect(rows[0]).toContain("↑↓ · ctrl+x bg · esc")
    expect(rows[1]).toMatch(/^├ {3}[●○] /)
    expect(rows[2]).toMatch(new RegExp(`^╰ ${FOCUS_MARKER} [●○] `))
    expect(rows.slice(1).some((line) => line.includes("· ctrl+x b"))).toBe(false)
  })

  it("a single running call still gets the tree form with the marker", () => {
    const r = rig()
    r.start("a", "Bash", { command: "npm test" })
    r.tracker.setFocus("a")
    const rows = r.plain()
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatch(new RegExp(`${FOCUS_MARKER} [●○] `))
  })

  it("never uses the side-by-side row, and keeps the focused row on screen", () => {
    const r = rig()
    for (let i = 0; i < 12; i++) r.start(`c${i}`, "Bash", { command: `job ${i}` })
    r.tracker.setFocus("c11")
    const rows = r.plain(12)
    expect(rows.length).toBeLessThanOrEqual(6)
    expect(rows.some((line) => line.includes(`${FOCUS_MARKER} `))).toBe(true)
    expect(rows.every((line) => /^(● |○ |├ |╰ )/.test(line))).toBe(true)
  })

  it("a paused tree shows no focus marker and no keys", () => {
    const r = rig()
    r.start("a", "Bash", { command: "npm test" })
    r.start("b", "Grep", { pattern: "TODO" })
    r.tracker.setFocus("a")
    const rows = r.plain(50, true)
    expect(rows.join("\n")).not.toContain(FOCUS_MARKER)
    expect(rows[0]).not.toContain("esc")
  })
})
