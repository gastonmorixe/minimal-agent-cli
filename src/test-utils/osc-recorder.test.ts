import { describe, expect, test } from "bun:test"

import { oscPayloads, recordOsc } from "./osc-recorder.ts"

describe("recordOsc", () => {
  test("finds each OSC with its code, payload, end and offset", () => {
    const log = recordOsc("a\x1b]2;one;two\x1b\\b\x1b]9;4;3;0\x07\x1b]112\x07")
    expect(log.osc).toEqual([
      { code: 2, payload: "one;two", end: "ST", offset: 1 },
      { code: 9, payload: "4;3;0", end: "BEL", offset: 15 },
      { code: 112, payload: "", end: "BEL", offset: 25 },
    ])
    expect(oscPayloads(log, 9)).toEqual(["4;3;0"])
  })

  test("finds the three probe queries, and each short form", () => {
    const names = (text: string) => recordOsc(text).queries.map((query) => query.name)
    expect(names("\x1b]7501;?\x1b\\\x1b[>0q\x1b[c")).toEqual(["status", "name", "fence"])
    expect(names("\x1b[>q\x1b[0c")).toEqual(["name", "fence"])
    // Cursor style, a DA1 reply, secondary DA and a cursor move are no queries.
    expect(names("\x1b[2 q\x1b[?62;4c\x1b[>c\x1b[2C")).toEqual([])
  })

  test("finds the title stack operations", () => {
    expect(recordOsc("\x1b[22;2t\x1b[23;2t\x1b[18t\x1b[22;0t\x1b[23;0t").titleStack).toEqual([
      { op: "save", code: 2, offset: 0 },
      { op: "restore", code: 2, offset: 7 },
      { op: "save", code: 0, offset: 19 },
      { op: "restore", code: 0, offset: 26 },
    ])
  })

  test("reports an OSC with no end", () => {
    const log = recordOsc("\x1b]2;cut\x1b[2K\x1b]2;last")
    expect(log.osc).toEqual([])
    expect(log.broken.map((item) => item.text)).toEqual(["\x1b]2;cut", "\x1b]2;last"])
  })

  test("reads bytes as UTF-8", () => {
    const log = recordOsc(new TextEncoder().encode("\x1b]2;日本“x”\x1b\\"))
    expect(oscPayloads(log, 2)).toEqual(["日本“x”"])
  })
})
