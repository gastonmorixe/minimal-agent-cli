import { describe, expect, it } from "bun:test"

import { FakeCompositor, FakeOutput, FakeTTYInput } from "./editor-controller.fixtures.ts"
import {
  EditorController,
  FOOTER_LAYER_ARMED,
  FOOTER_LAYER_OVERLAY,
  FOOTER_PRIORITY_ARMED,
  FOOTER_PRIORITY_OVERLAY,
} from "./editor-controller.ts"
import { fitLiveAreaToRows, liveAreaRowBudget } from "./ui/live-area-fit.ts"

function viewport(withFooter = true) {
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  output.columns = 36
  const compositor = new FakeCompositor()
  const ctrl = new EditorController({
    prompt: "> ",
    continuationPrompt: "  ",
    compositor: compositor as any,
    stdin: stdin as any,
    output: output as any,
    resizeDebounceMs: 0,
    maxLiveHeight: () => Math.max(2, Math.floor(output.rows / 2)),
  })
  ctrl.start()
  ctrl.setStatus("BUSY")
  if (withFooter) ctrl.setFooterLines(["STATUS"])
  ctrl.setBuffer("first\nDRAFT")
  function resize(rows: number) {
    output.rows = rows
    ctrl.notifyResize()
    const { lines, cursor } = compositor.last()
    expect(compositor.liveHeight).toBe(lines.length)
    return fitLiveAreaToRows(lines, cursor, liveAreaRowBudget(rows), output.columns)
  }
  return { ctrl, stdin, compositor, resize }
}

describe("EditorController viewport", () => {
  it("keeps the active line through a height cycle and accepts input at the cursor", () => {
    const { ctrl, stdin, resize } = viewport()
    try {
      const regular = resize(24)
      expect(regular.lines).toEqual(["BUSY", "", "> first", "  DRAFT", "", "STATUS"])
      expect(regular.cursor).toEqual({ row: 3, col: 7 })
      for (const height of [10, 6]) {
        const { lines, cursor } = resize(height)
        expect(lines[cursor!.row]).toBe("  DRAFT")
        expect(cursor!.col).toBe(7)
        expect(lines.at(-1)).toBe("STATUS")
      }
      stdin.send("!")
      expect(ctrl.buffer().toString()).toBe("first\nDRAFT!")
      const small = resize(6)
      expect(small.lines[small.cursor!.row]).toBe("  DRAFT!")
      expect(small.cursor!.col).toBe(8)
      expect(resize(24)).toEqual({
        lines: ["BUSY", "", "> first", "  DRAFT!", "", "STATUS"],
        cursor: { row: 3, col: 8 },
      })
    } finally {
      ctrl.stop()
    }
  })

  it("keeps the active draft through tall status updates before the first footer", () => {
    const { ctrl, compositor, stdin, resize } = viewport(false)
    try {
      const tree = Array.from({ length: 32 }, (_, index) => `task ${index}`)
      for (const height of [24, 10, 6, 24]) {
        resize(height)
        ctrl.setStatus(tree.slice(0, height + 1))
        const frame = compositor.last()
        const budget = liveAreaRowBudget(height)
        const { lines, cursor } = fitLiveAreaToRows(frame.lines, frame.cursor, budget, 36)
        expect(lines[cursor!.row]).toBe("  DRAFT")
        expect(cursor!.col).toBe(7)
      }
      stdin.send("!")
      ctrl.setStatus("updated")
      expect(compositor.last().lines).toEqual(["updated", "", "> first", "  DRAFT!"])
    } finally {
      ctrl.stop()
    }
  })

  it("fits the last default row before the hard cut, even with a queue and tool tree", () => {
    const { ctrl, compositor, resize } = viewport()
    try {
      ctrl.setStatus(["BUSY", "child"])
      ctrl.setDecorationLines(["queue"])
      ctrl.setFooterLines(["extra", "secondary", "STATUS"])
      for (const height of [6, 5, 4]) {
        const { lines, cursor } = resize(height)
        expect(lines.at(-1)).toBe("STATUS")
        expect(lines[cursor!.row]).toBe("  DRAFT")
        expect(compositor.last().lines).toEqual(lines)
      }
      expect(resize(3)).toEqual({ lines: ["  DRAFT"], cursor: { row: 0, col: 7 } })
      expect(resize(24).lines.slice(-4)).toEqual(["", "extra", "secondary", "STATUS"])
    } finally {
      ctrl.stop()
    }
  })

  it("keeps earlier diagnostics before secondary rows and does not trim at unknown height", () => {
    const { ctrl, resize } = viewport()
    try {
      ctrl.setFooterLines(["diagnostic", "secondary", "STATUS"])
      expect(resize(6).lines).toEqual(["BUSY", "  DRAFT", "diagnostic", "STATUS"])
      expect(resize(0).lines).toEqual([
        "BUSY",
        "",
        "  DRAFT",
        "",
        "diagnostic",
        "secondary",
        "STATUS",
      ])
    } finally {
      ctrl.stop()
    }
  })

  it("deduplicates identical output between non-default winners", () => {
    const { ctrl, compositor, resize } = viewport()
    try {
      resize(6)
      ctrl.setFooterLayer(FOOTER_LAYER_OVERLAY, ["same"], { priority: FOOTER_PRIORITY_OVERLAY })
      const calls = compositor.liveAreaCalls.length
      ctrl.setFooterLayer(FOOTER_LAYER_ARMED, ["same"], { priority: FOOTER_PRIORITY_ARMED })
      ctrl.clearFooterLayer(FOOTER_LAYER_ARMED)
      expect(compositor.liveAreaCalls).toHaveLength(calls)
    } finally {
      ctrl.stop()
    }
  })

  it("keeps the physical cursor row of a tall wrapped draft after shrink", () => {
    const { ctrl, stdin, resize } = viewport()
    try {
      ctrl.setBuffer(`first\n${"x".repeat(178)}TAIL`)
      const regular = resize(24)
      expect(regular.lines[regular.cursor!.row]).toBe("TAIL")
      expect(resize(4)).toEqual({ lines: ["TAIL", "STATUS"], cursor: { row: 0, col: 4 } })
      stdin.send("\x1b[D")
      stdin.send("!")
      expect(resize(4)).toEqual({ lines: ["TAI!L", "STATUS"], cursor: { row: 0, col: 4 } })
      const restored = resize(24)
      expect(restored.lines[restored.cursor!.row]).toBe("TAI!L")
      expect(restored.lines).toContain("> first")
    } finally {
      ctrl.stop()
    }
  })

  it("repaints when identical rows switch between default and menu ownership", () => {
    const { ctrl, compositor, resize } = viewport()
    try {
      const rows = ["first item", "second item", "STATUS"]
      ctrl.setFooterLines(rows)
      const compact = resize(4)
      expect(compact.lines).toEqual(["  DRAFT", "STATUS"])
      ctrl.setFooterLayer(FOOTER_LAYER_OVERLAY, rows, { priority: FOOTER_PRIORITY_OVERLAY })
      expect(compositor.last().lines.slice(-3)).toEqual(rows)
      ctrl.clearFooterLayer(FOOTER_LAYER_OVERLAY)
      expect(compositor.last()).toEqual(compact)
    } finally {
      ctrl.stop()
    }
  })

  it("keeps the winning menu or confirmation and leaves modal ownership intact", () => {
    const { ctrl, resize } = viewport()
    try {
      ctrl.setFooterLayer(FOOTER_LAYER_OVERLAY, ["menu", "item"], {
        priority: FOOTER_PRIORITY_OVERLAY,
      })
      expect(resize(10).lines.slice(-2)).toEqual(["menu", "item"])
      ctrl.setFooterLayer(FOOTER_LAYER_ARMED, ["confirm"], { priority: FOOTER_PRIORITY_ARMED })
      expect(resize(10).lines.at(-1)).toBe("confirm")
      ctrl.clearFooterLayer(FOOTER_LAYER_ARMED)
      ctrl.openOverlay("modal")
      expect(resize(6)).toEqual({ lines: ["BUSY", "", "menu", "item"], cursor: { row: 0, col: 0 } })
    } finally {
      ctrl.stop()
    }
  })
})
