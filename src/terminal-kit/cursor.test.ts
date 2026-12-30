import { describe, expect, it } from "bun:test"

import { cursorRowOffset, cursorVisualCol, wrapRows } from "./cursor.ts"

describe("cursor", () => {
  it("wrapRows handles the exact-fill case", () => {
    expect(wrapRows(0, 80)).toBe(1)
    expect(wrapRows(1, 80)).toBe(1)
    expect(wrapRows(80, 80)).toBe(1)
    expect(wrapRows(81, 80)).toBe(2)
    expect(wrapRows(160, 80)).toBe(2)
    expect(wrapRows(161, 80)).toBe(3)
  })

  it("cursorRowOffset keeps an exact-fill cursor on the current row", () => {
    expect(cursorRowOffset(2, 0, 80)).toBe(0)
    expect(cursorRowOffset(2, 78, 80)).toBe(0) // total=80, edge of row 0
    expect(cursorRowOffset(2, 79, 80)).toBe(1) // total=81, wrapped
    expect(cursorRowOffset(0, 80, 80)).toBe(0) // exact-fill stays on row 0
    expect(cursorRowOffset(0, 81, 80)).toBe(1)
  })

  it("cursorVisualCol returns the right edge for exact-fill", () => {
    expect(cursorVisualCol(0, 0, 80)).toBe(0)
    expect(cursorVisualCol(0, 80, 80)).toBe(80)
    expect(cursorVisualCol(2, 78, 80)).toBe(80)
    expect(cursorVisualCol(2, 79, 80)).toBe(1)
  })
})
