import { describe, expect, it } from "bun:test"

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { FakeTerminal } from "../../test-utils/fake-terminal.ts"
import { clipRow, MAX_OPEN_ROW, PreviewRowFilter } from "./preview-row-filter.ts"

const ERASE = "\r\x1b[K"
const MARK = "\x1b[2m…\x1b[0m"

/** What a terminal of `cols` cells shows after `out`, scrollback included. */
function screen(out: string, cols: number): string {
  const term = new FakeTerminal({ cols, rows: 6, scrollbackLimit: 500 })
  term.feed(out.replaceAll("\n", "\r\n"))
  return term.fullText().trimEnd()
}

describe("clipRow", () => {
  it("returns null for a row that fits exactly", () => {
    expect(clipRow("x".repeat(10), 10)).toBeNull()
  })

  it("keeps the newest cells after a dim ellipsis", () => {
    expect(clipRow("0123456789a", 10)).toBe(`${MARK}23456789a`)
  })

  it("shows only the ellipsis at one column", () => {
    expect(clipRow("abc", 1)).toBe(MARK)
  })

  it("does not split wide graphemes", () => {
    expect(clipRow("日本語日本語", 6)).toBe(`${MARK}本語`)
    expect(clipRow("abcdef👩‍💻", 7)).toBe(`${MARK}ef👩‍💻`)
    expect(clipRow("abcdefe\u0301", 3)).toBe(`${MARK}fe\u0301`)
  })

  it("keeps the style and the link of the tail", () => {
    const link = "\x1b]8;;https://example.com\x1b\\"
    expect(clipRow(`\x1b[31mabc${link}defghi`, 4)).toBe(`${MARK}\x1b[31m${link}ghi`)
  })

  it("does not draw the ellipsis of mdstream a second time", () => {
    const clip = clipRow(`${MARK}abcdefgh`, 5) ?? ""
    expect(clip.split("…")).toHaveLength(2)
    expect(clip.endsWith("efgh")).toBe(true)
  })

  it("counts a tab up to its tab stop", () => {
    expect(clipRow("\tab", 10)).toBeNull()
    expect(clipRow("\tabc", 10)).toBe(`${MARK}      abc`)
  })
})

describe("PreviewRowFilter", () => {
  it("does not change bytes at the spawn width, wider, or with no known width", () => {
    const chunks = [
      "abc",
      "def\r",
      "\x1b[Kabcdefghijklmnop",
      `${ERASE}${MARK}lmnop`,
      "\x1b[1A\r",
      "\x1b[J\x1b[1mfull\x1b[22m text that wraps\n\n│ a │\n",
      "open\r",
    ]
    for (const columns of [10, 11, undefined, 0]) {
      const filter = new PreviewRowFilter(10)
      const out = chunks.map((chunk) => filter.push(chunk, columns)).join("") + filter.flush()
      expect(out).toBe(chunks.join(""))
    }
  })

  it("appends without a repaint while the preview fits, then clips", () => {
    const filter = new PreviewRowFilter(20)
    expect(filter.push("abcde", 8)).toBe("abcde")
    expect(filter.push("fgh", 8)).toBe("fgh")
    expect(filter.push("i", 8)).toBe(`${ERASE}${MARK}cdefghi`)
  })

  it("writes the full line when mdstream commits a clipped preview with LF only", () => {
    const filter = new PreviewRowFilter(20)
    const out = filter.push("abcdefghijkl", 8) + filter.push("\n", 8) + filter.push("next\n", 8)
    expect(out).toBe(`${MARK}fghijkl${ERASE}abcdefghijkl\nnext\n`)
    expect(screen(out, 8)).toBe("abcdefgh\nijkl\nnext")
  })

  it("handles several previews and commits in one chunk", () => {
    const filter = new PreviewRowFilter(20)
    const out = filter.push(
      `**abcdefghij**${ERASE}abcdefghij\n0123456789${ERASE}${MARK}123456789x${ERASE}0123456789x\nab`,
      8,
    )
    expect(out).toBe(
      `${MARK}fghij**${ERASE}abcdefghij\n${MARK}3456789${ERASE}${MARK}\x1b[2m\x1b[0m456789x${ERASE}0123456789x\nab`,
    )
    expect(screen(out, 8)).toBe("abcdefgh\nij\n01234567\n89x\nab")
  })

  it("passes committed lines through unchanged", () => {
    const text = `\x1b[2m${"─".repeat(20)}\x1b[0m\n│ a │ ${"b".repeat(12)} │\n`
    expect(new PreviewRowFilter(20).push(text, 8)).toBe(text)
  })

  it("restores a committed line that arrives in two chunks, with its own styles", () => {
    const filter = new PreviewRowFilter(20)
    filter.push("plain \x1b[31mred te", 8)
    expect(filter.push("xt\x1b[0m\n", 8)).toBe(`\x1b[0m${ERASE}plain \x1b[31mred text\x1b[0m\n`)
  })

  it("shows an open clipped row in full at EOF", () => {
    const filter = new PreviewRowFilter(20)
    const out = filter.push("abcdefghijkl", 8) + filter.flush()
    expect(screen(out, 8)).toBe("abcdefgh\nijkl")
    expect(filter.flush()).toBe("")
  })

  it("does not move up from a clipped row", () => {
    const filter = new PreviewRowFilter(20)
    filter.push("abcdefghijkl", 8)
    expect(filter.push("\x1b[1A\r", 8)).toBe("")
    expect(filter.push("\x1b[Jdone\n", 8)).toBe(`${ERASE}done\n`)
  })

  it("uses the width of each push", () => {
    const filter = new PreviewRowFilter(20)
    expect(filter.push("abcdefghij", 20)).toBe("abcdefghij")
    expect(filter.push("k", 8)).toBe(`${ERASE}${MARK}efghijk`)
    expect(filter.push("l", 20)).toBe(`${ERASE}abcdefghijkl`)
    expect(filter.push("m", 20)).toBe("m")
  })

  it("stops tracking a row that is too long for a preview, and loses no text", () => {
    const filter = new PreviewRowFilter(20)
    const long = "x".repeat(MAX_OPEN_ROW)
    filter.push(long, 8)
    expect(filter.push("yz", 8)).toBe(`${ERASE}${long}yz`)
    expect(filter.push("more", 8)).toBe("more")
    expect(filter.push("\nabcdefghi", 8)).toBe(`\n${MARK}cdefghi`)
  })

  it("leaves only committed text for every split of the stream", () => {
    const source =
      `**bold** 日本語 and mor${ERASE}\x1b[1mbold\x1b[22m 日本語 and more\n` +
      `plain text line\nshort\n${MARK}tail of a prev${ERASE}the end of a preview\n`
    const want = screen("bold 日本語 and more\nplain text line\nshort\nthe end of a preview\n", 9)
    for (let i = 0; i <= source.length; i++) {
      // The caller never splits an escape. A CR before one is a legal split.
      if (/\u001b(?:\[\d*)?$/u.test(source.slice(0, i))) continue
      const filter = new PreviewRowFilter(24)
      const parts = [filter.push(source.slice(0, i), 9), filter.push(source.slice(i), 9)]
      expect(screen(parts.join("") + filter.flush(), 9)).toBe(want)
    }
  })

  it("never paints an open row wider than the terminal", () => {
    const filter = new PreviewRowFilter(40)
    let out = ""
    for (const char of "a日b👩‍💻c⚠️d".repeat(4)) {
      out += filter.push(char, 7)
      expect(displayWidth(out.slice(out.lastIndexOf(ERASE) + 1))).toBeLessThanOrEqual(7)
    }
  })
})
