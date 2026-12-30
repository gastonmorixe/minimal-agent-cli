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
