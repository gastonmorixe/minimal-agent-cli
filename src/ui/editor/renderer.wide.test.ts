import { describe, expect, it } from "bun:test"

import { EditorBuffer } from "../../input/editor-buffer.ts"

import {
  computeCursorVisualPos,
  EditorRenderer,
  findColAtVisualPos,
  visualRowsInLine,
} from "./renderer.ts"

describe("EditorRenderer with a wide glyph at the last cell", () => {
  const renderer = new EditorRenderer({ prompt: "> ", continuationPrompt: "  " })

  it("keeps the cursor after the last glyph when the previous row has a gap", () => {
    for (const wide of ["界", "\u{1f600}"]) {
      const buf = new EditorBuffer()
      buf.insert(`abc${wide}Z`)
      expect(renderer.render(buf, { columns: 6 })).toEqual({
        lines: ["> abc", `${wide}Z`],
        cursor: { row: 1, col: 3 },
      })
      buf.col = 4
      expect(renderer.render(buf, { columns: 6 }).cursor).toEqual({ row: 1, col: 2 })
      buf.col = 3
      expect(renderer.render(buf, { columns: 6 }).cursor).toEqual({ row: 1, col: 0 })
    }
  })

  it("only adds a cursor row when the last painted row is full", () => {
    const buf = new EditorBuffer()
    buf.insert("abc界abce\u0301")
    expect(renderer.measureRows(buf, 6)).toBe(3)
    expect(renderer.render(buf, { columns: 6 })).toEqual({
      lines: ["> abc", "界abce\u0301", ""],
      cursor: { row: 2, col: 0 },
    })
    buf.insert("Z")
    expect(renderer.render(buf, { columns: 6 })).toEqual({
      lines: ["> abc", "界abce\u0301", "Z"],
      cursor: { row: 2, col: 1 },
    })
    expect(renderer.measureRows(buf, 6)).toBe(3)
  })

  it("maps arrow navigation to the same rows after repeated gaps", () => {
    const text = "abc界abc界abc界Z"
    expect(visualRowsInLine(text, 2, 6)).toBe(4)
    expect(computeCursorVisualPos(text, 13, 2, 6)).toEqual({
      visualRow: 3,
      visualCol: 3,
      rowsInLine: 4,
    })
    expect(findColAtVisualPos(text, 2, 2, 2, 6)).toBe(8)
  })
})
