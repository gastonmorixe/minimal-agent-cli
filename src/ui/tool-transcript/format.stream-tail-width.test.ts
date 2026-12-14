/**
 * `renderStreamedTail` must keep each row it writes inside the terminal
 * width. A row wider than `cols` makes the terminal soft-wrap it into the
 * gutter. The shared rule is the one of `clampTranscriptRow`: each row has
 * a display width of `cols - 1` or less (1 cell of wrap safety).
 */
import { describe, expect, it } from "bun:test"
import type { TruncationInfo } from "@minimal-agent/core/host/truncation"
import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { clampBodyWithHint, renderStreamedTail } from "./format.ts"
import { toolPreviewBodyWidth } from "./preview-width.ts"

/** Strip ANSI escapes so the width check sees only visible cells. */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
}

/** A footer that is much wider than a small terminal. */
const LONG_TRUNC: TruncationInfo = {
  truncated: true,
  shownBytes: 64_000_000,
  shownLines: 123_456,
  totalBytes: 7_500_000_000,
  totalLines: 987_654_321,
  cutLine: 123_456,
}

/** The caller (`flushLineToBuffer`) clamps the held line to the body width. */
function bodyLine(cols: number, text: string): string {
  const width = toolPreviewBodyWidth(cols) ?? text.length
  return clampBodyWithHint(text, width)
}

function render(
  cols: number,
  opts: {
    bufferedLastLine: string | null
    streamedLineCount: number
    budget: number
    truncInfo?: TruncationInfo
    isError?: boolean
  },
): string[] {
  const written: string[] = []
  renderStreamedTail({ ...opts, cols, writeTranscript: (line) => written.push(line) })
  return written
}

function expectRowsFit(rows: string[], cols: number): void {
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) {
    const width = displayWidth(stripAnsi(row))
    expect({ row: stripAnsi(row), width }).toEqual({
      row: stripAnsi(row),
      width: Math.min(width, cols - 1),
    })
  }
}

describe("renderStreamedTail keeps each row inside cols", () => {
  const long = "x".repeat(200)

  it("no buffered line, long truncation footer", () => {
    const cols = 30
    expectRowsFit(
      render(cols, {
        bufferedLastLine: null,
        streamedLineCount: 0,
        budget: 10,
        truncInfo: LONG_TRUNC,
      }),
      cols,
    )
  })

  it("no buffered line, no footer: the (no output) row", () => {
    const cols = 12
    expectRowsFit(render(cols, { bufferedLastLine: null, streamedLineCount: 0, budget: 10 }), cols)
  })

  it("buffered line and long truncation footer", () => {
    const cols = 30
    const rows = render(cols, {
      bufferedLastLine: bodyLine(cols, long),
      streamedLineCount: 500_000,
      budget: 10,
      truncInfo: LONG_TRUNC,
      isError: true,
    })
    expect(rows.length).toBe(3)
    expectRowsFit(rows, cols)
  })

  it("buffered line and elision footer with no truncInfo (many lines cut)", () => {
    const cols = 12
    const rows = render(cols, {
      bufferedLastLine: bodyLine(cols, long),
      streamedLineCount: 987_654_321,
      budget: 10,
    })
    expect(rows.length).toBe(3)
    expectRowsFit(rows, cols)
  })

  it("buffered line and no footer: the closing row", () => {
    const cols = 30
    const rows = render(cols, {
      bufferedLastLine: bodyLine(cols, long),
      streamedLineCount: 1,
      budget: 10,
    })
    expect(rows.length).toBe(1)
    expectRowsFit(rows, cols)
  })

  it("empty buffered line with a footer", () => {
    const cols = 30
    expectRowsFit(
      render(cols, {
        bufferedLastLine: "",
        streamedLineCount: 50,
        budget: 10,
        truncInfo: LONG_TRUNC,
      }),
      cols,
    )
  })

  it("keeps the rows unchanged when cols is undefined", () => {
    const written: string[] = []
    renderStreamedTail({
      bufferedLastLine: null,
      streamedLineCount: 0,
      budget: 10,
      truncInfo: LONG_TRUNC,
      writeTranscript: (line) => written.push(line),
    })
    expect(written.length).toBe(1)
    expect(stripAnsi(written[0] ?? "")).not.toContain("...(+")
  })
})
