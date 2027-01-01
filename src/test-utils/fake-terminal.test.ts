import { describe, expect, test } from "bun:test"

import { FakeTerminal } from "./fake-terminal.ts"

function screenOf(...chunks: string[]): string {
  const term = new FakeTerminal({ cols: 40, rows: 3 })
  for (const chunk of chunks) term.feed(chunk)
  return term.screen()[0]
}

describe("FakeTerminal OSC handling", () => {
  test("an OSC ends at ESC \\ and the text after it shows", () => {
    expect(screenOf("a\x1b]2;title\x1b\\b")).toBe("ab")
  })

  test("an OSC ends at BEL", () => {
    expect(screenOf("a\x1b]2;title\x07b")).toBe("ab")
  })

  test("text between an ESC \\ OSC and a later BEL is not lost", () => {
    expect(screenOf("\x1b]2;one\x1b\\middle\x1b]2;two\x07end")).toBe("middleend")
  })

  test("an OSC that is cut at each byte shows only the text", () => {
    const text = "a\x1b]7501;state=idle\x1b\\b"
    for (let cut = 1; cut < text.length; cut++) {
      expect(screenOf(text.slice(0, cut), text.slice(cut))).toBe("ab")
    }
  })

  test("another escape inside an OSC cancels the OSC", () => {
    expect(screenOf("a\x1b]2;title\x1b[2Cb")).toBe("a  b")
  })
})
