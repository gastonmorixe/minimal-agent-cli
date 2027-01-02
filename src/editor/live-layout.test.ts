import { describe, expect, it } from "bun:test"

import { FakeTTYInput } from "../editor-controller.fixtures.ts"
import { EditorController } from "../editor-controller.ts"
import { FakeTerminal } from "../test-utils/fake-terminal.ts"
import { Compositor } from "../ui/compositor.ts"
import { editorLayout } from "./live-layout.ts"

it("cuts a styled grapheme as one unit and leaves deliberate blank lines alone", () => {
  const frame = {
    head: [],
    statusGap: false,
    indicator: null,
    lines: ["\x1b[31me\u0301abc\x1b[0m", ""],
    cursor: { row: 1, col: 0 },
    footer: ["status"],
    defaultFooter: true,
    rows: 4,
    columns: 4,
  }
  expect(editorLayout({ ...frame, hasInputBeforeCursor: true })).toEqual({
    lines: ["abc", "status"],
    cursor: { row: 0, col: 3 },
  })
  expect(editorLayout({ ...frame, hasInputBeforeCursor: false })).toEqual({
    lines: ["", "status"],
    cursor: { row: 0, col: 0 },
  })
})

it("reserves the supplied picker rows after the active input", () => {
  const frame = {
    head: ["BUSY"],
    statusGap: true,
    indicator: null,
    lines: ["abcd", ""],
    cursor: { row: 1, col: 0 },
    footer: ["menu", "item", "user"],
    defaultFooter: false,
    pinnedFooter: true,
    rows: 6,
    columns: 4,
    hasInputBeforeCursor: true,
  }
  expect(editorLayout(frame)).toEqual({
    lines: ["bcd", ...frame.footer],
    cursor: { row: 0, col: 3 },
  })
  expect(editorLayout({ ...frame, lines: ["abcd", "Z"], cursor: { row: 1, col: 1 } })).toEqual({
    lines: ["Z", ...frame.footer],
    cursor: { row: 0, col: 1 },
  })
})

describe("panel rows (U-CLI-04, RW-132)", () => {
  const panel = ["TITLE", "row 1", "row 2", "keys"]
  const frame = {
    head: ["tool 1", "tool 2", "queue 1"],
    statusGap: true,
    indicator: null,
    lines: ["> draft", "  more"],
    cursor: { row: 1, col: 6 },
    footer: ["status"],
    defaultFooter: true,
    columns: 40,
    panel,
  }

  it("puts the panel between the head and the editor when the rows fit", () => {
    expect(editorLayout({ ...frame, rows: 40 })).toEqual({
      lines: ["tool 1", "tool 2", "queue 1", "", ...panel, "> draft", "  more", "", "status"],
      cursor: { row: 9, col: 6 },
    })
  })

  it("head rows go first, the tool tree before the queue, and the panel stays", () => {
    // 12 rows: the limit is 10. Panel 4, editor 2, status 1, blank 1: 2 rows are free.
    expect(editorLayout({ ...frame, rows: 12 }).lines).toEqual([
      "tool 2",
      "queue 1",
      ...panel,
      "> draft",
      "  more",
      "",
      "status",
    ])
    expect(editorLayout({ ...frame, rows: 11 }).lines).toEqual([
      "queue 1",
      ...panel,
      "> draft",
      "  more",
      "",
      "status",
    ])
  })

  it("then the blank goes, then the editor window, and never a panel row", () => {
    expect(editorLayout({ ...frame, rows: 9 })).toEqual({
      lines: [...panel, "> draft", "  more", "status"],
      cursor: { row: 5, col: 6 },
    })
    expect(editorLayout({ ...frame, rows: 8 })).toEqual({
      lines: [...panel, "  more", "status"],
      cursor: { row: 4, col: 6 },
    })
    // Less room than the panel: each panel row and the cursor row are still there.
    expect(editorLayout({ ...frame, rows: 5 })).toEqual({
      lines: [...panel, "  more"],
      cursor: { row: 4, col: 6 },
    })
  })

  it("puts the cursor on the first panel row when the panel has the keys", () => {
    expect(editorLayout({ ...frame, rows: 11, panelCursor: 5 }).cursor).toEqual({ row: 1, col: 5 })
  })

  it("an empty panel is the layout of today", () => {
    const { panel: _panel, ...plain } = frame
    expect(editorLayout({ ...frame, panel: [], rows: 12 })).toEqual(
      editorLayout({ ...plain, rows: 12 }),
    )
  })
})

function exactFill(rows: number, footer: boolean, text: string) {
  const term = new FakeTerminal({ cols: 36, rows, elPreservesWrapPending: true })
  const output = {
    columns: term.cols,
    rows,
    isTTY: true,
    write(chunk: string) {
      term.feed(chunk)
      return true
    },
  }
  const compositor = new Compositor({ output })
  const stdin = new FakeTTYInput()
  const ctrl = new EditorController({
    prompt: "> ",
    continuationPrompt: "  ",
    stdin: stdin as unknown as NodeJS.ReadStream,
    output: output as unknown as NodeJS.WriteStream,
    compositor,
    maxLiveHeight: () => Math.max(2, Math.floor(rows / 2)),
  })
  compositor.mount()
  ctrl.start()
  try {
    if (footer) ctrl.setFooterLines(["secondary", "status"])
    ctrl.setBuffer(text.slice(0, -1))
    stdin.send(text.slice(-1))
    expect(ctrl.buffer().toString()).toBe(text)
    const { row, col } = term.cursor()
    const screen = term.screen()
    if (footer) expect(screen).toContain("status")
    return { current: screen[row], previous: screen[row - 1], col }
  } finally {
    ctrl.stop()
    compositor.unmount()
  }
}

describe("exact fill in the last available editor row", () => {
  const text = `${"x".repeat(105)}Z`
  it("keeps the last typed cell before a free cursor cell without a footer", () => {
    const frame = exactFill(3, false, text)
    expect(frame.current).toBe(`${"x".repeat(34)}Z`)
    expect(frame.col).toBe(35)
  })

  it("keeps the last typed cell and the default footer", () => {
    const frame = exactFill(4, true, text)
    expect(frame.current).toBe(`${"x".repeat(34)}Z`)
    expect(frame.col).toBe(35)
  })

  it("does not cut through a wide glyph at the start of the tail", () => {
    const frame = exactFill(4, true, `${"x".repeat(70)}界${"y".repeat(33)}Z`)
    expect(frame.current).toBe(`${"y".repeat(33)}Z`)
    expect(frame.col).toBe(34)
  })

  it("retains the normal wrap cursor when a second draft row fits", () => {
    const frame = exactFill(5, true, text)
    expect(frame.previous).toBe(`${"x".repeat(35)}Z`)
    expect(frame.current).toBe("")
    expect(frame.col).toBe(0)
  })
})
