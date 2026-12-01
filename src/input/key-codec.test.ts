import { describe, expect, it } from "bun:test"

import {
  chordName,
  isKittyFunctionalKey,
  isTypableKeyCode,
  parseChordKey,
  parseCsiUKey,
  parseXtermOtherKey,
} from "./key-codec.ts"

describe("isKittyFunctionalKey / isTypableKeyCode", () => {
  it("flags kitty modifier, lock and keypad codes as functional", () => {
    // 57358 CapsLock, 57399 KP_0, 57441 LShift, 57443 LAlt, 57444 LSuper, 57452 RMeta
    for (const cp of [57344, 57358, 57399, 57441, 57443, 57444, 57452, 63743]) {
      expect(isKittyFunctionalKey(cp)).toBe(true)
      expect(isTypableKeyCode(cp)).toBe(false)
    }
  })

  it("keeps normal text typable", () => {
    for (const ch of ["a", "Z", "/", "$", " ", "é", "😀", "漢"]) {
      const cp = ch.codePointAt(0) ?? 0
      expect(isKittyFunctionalKey(cp)).toBe(false)
      expect(isTypableKeyCode(cp)).toBe(true)
    }
  })

  it("rejects control codes", () => {
    for (const cp of [0, 9, 13, 27, 0x7f]) expect(isTypableKeyCode(cp)).toBe(false)
  })
})

describe("parseCsiUKey event types", () => {
  it("defaults to press and reads repeat/release", () => {
    expect(parseCsiUKey("\x1b[57441;2u")?.eventType).toBe(1)
    expect(parseCsiUKey("\x1b[57441;2:2u")?.eventType).toBe(2)
    expect(parseCsiUKey("\x1b[57441;1:3u")?.eventType).toBe(3)
  })
})

const CTRL_X = { modifier: "ctrl", letter: "x" } as const

describe("parseChordKey: Ctrl+X in all three encodings", () => {
  it("decodes the legacy byte \\x18", () => {
    expect(parseChordKey("\x18")).toEqual({ ...CTRL_X, eventType: 1 })
  })

  it("decodes kitty CSI-u, with and without the press event type", () => {
    expect(parseChordKey("\x1b[120;5u")).toEqual({ ...CTRL_X, eventType: 1 })
    expect(parseChordKey("\x1b[120;5:1u")).toEqual({ ...CTRL_X, eventType: 1 })
  })

  it("ignores the CapsLock and NumLock bits", () => {
    // 69 = 1 + ctrl(4) + capslock(64). 133 = 1 + ctrl(4) + numlock(128).
    expect(parseChordKey("\x1b[120;69u")).toEqual({ ...CTRL_X, eventType: 1 })
    expect(parseChordKey("\x1b[120;133u")).toEqual({ ...CTRL_X, eventType: 1 })
    expect(parseChordKey("\x1b[120;197:1u")).toEqual({ ...CTRL_X, eventType: 1 })
  })

  it("keeps the repeat and release event types so the caller can ignore them", () => {
    expect(parseChordKey("\x1b[120;5:2u")?.eventType).toBe(2)
    expect(parseChordKey("\x1b[120;5:3u")?.eventType).toBe(3)
  })

  it("decodes xterm modifyOtherKeys, with the lock bits ignored", () => {
    expect(parseChordKey("\x1b[27;5;120~")).toEqual({ ...CTRL_X, eventType: 1 })
    expect(parseChordKey("\x1b[27;69;120~")).toEqual({ ...CTRL_X, eventType: 1 })
  })

  it("does not name Ctrl+Shift+X, Ctrl+Alt+X, Shift+X or plain x", () => {
    expect(parseChordKey("\x1b[120;6u")).toBeNull()
    expect(parseChordKey("\x1b[120;7u")).toBeNull()
    expect(parseChordKey("\x1b[120;8u")).toBeNull()
    expect(parseChordKey("\x1b[120;2u")).toBeNull()
    expect(parseChordKey("\x1b[120u")).toBeNull()
    expect(parseChordKey("\x1b[27;6;120~")).toBeNull()
    expect(parseChordKey("\x1b[27;7;120~")).toBeNull()
    expect(parseChordKey("x")).toBeNull()
  })

  it("does not name the upper-case code (Ctrl+Shift+X reported as 88)", () => {
    expect(parseChordKey("\x1b[88;5u")).toBeNull()
  })

  it("is the same press in every encoding", () => {
    const forms = ["\x18", "\x1b[120;5u", "\x1b[120;5:1u", "\x1b[120;69u", "\x1b[27;5;120~"]
    for (const form of forms) expect(parseChordKey(form)).toEqual({ ...CTRL_X, eventType: 1 })
  })
})

describe("parseChordKey: other chords", () => {
  it("decodes every legacy Ctrl+letter byte except Backspace, Tab, LF and CR", () => {
    for (let byte = 1; byte <= 26; byte++) {
      const letter = String.fromCharCode(0x60 + byte)
      const got = parseChordKey(String.fromCharCode(byte))
      if ([8, 9, 10, 13].includes(byte)) expect(got).toBeNull()
      else expect(got).toEqual({ modifier: "ctrl", letter, eventType: 1 })
    }
  })

  it("does not name NUL, ESC, DEL or a printable byte", () => {
    for (const unit of ["\x00", "\x1b", "\x1c", "\x7f", " ", "a"]) {
      expect(parseChordKey(unit)).toBeNull()
    }
  })

  it("decodes Alt+letter in the meta prefix, CSI-u and modifyOtherKeys forms", () => {
    const want = { modifier: "alt", letter: "x", eventType: 1 } as const
    expect(parseChordKey("\x1bx")).toEqual(want)
    expect(parseChordKey("\x1b[120;3u")).toEqual(want)
    expect(parseChordKey("\x1b[27;3;120~")).toEqual(want)
  })

  it("does not name Alt+Shift+letter, Alt+digit or a non-key CSI", () => {
    expect(parseChordKey("\x1bX")).toBeNull()
    expect(parseChordKey("\x1b1")).toBeNull()
    expect(parseChordKey("\x1b[120;4u")).toBeNull()
    expect(parseChordKey("\x1b[A")).toBeNull()
    expect(parseChordKey("\x1b[200~")).toBeNull()
    expect(parseChordKey("")).toBeNull()
  })

  it("does not name a chord with a Super, Hyper or Meta bit (Cmd+Ctrl+X is not Ctrl+X)", () => {
    // The wire value is 1 + bits: Super 8, Hyper 16, Meta 32.
    for (const mods of [13, 21, 37, 11, 19, 35]) {
      expect(parseChordKey(`\x1b[120;${mods}u`)).toBeNull()
      expect(parseChordKey(`\x1b[27;${mods};120~`)).toBeNull()
    }
  })

  it("still names the chord when a lock bit rides with a Super bit off", () => {
    // CapsLock 64 and NumLock 128 are masked out, then nothing else is left.
    for (const mods of [5, 69, 133, 197]) {
      expect(parseChordKey(`\x1b[120;${mods}u`)).toEqual({ ...CTRL_X, eventType: 1 })
    }
    // A Super bit with a lock bit is still not a chord.
    expect(parseChordKey("\x1b[120;77u")).toBeNull()
    expect(parseChordKey("\x1b[120;141u")).toBeNull()
  })

  it("names a chord with a canonical key name", () => {
    expect(chordName("ctrl", "x")).toBe("Ctrl+X")
    expect(chordName("alt", "y")).toBe("Alt+Y")
  })
})

describe("the low-level parsers keep Ctrl+X fields", () => {
  it("parseCsiUKey reads code 120, ctrl and the event type", () => {
    expect(parseCsiUKey("\x1b[120;5u")).toEqual({
      code: 120,
      modifiers: 5,
      eventType: 1,
      text: null,
    })
    expect(parseCsiUKey("\x1b[120;5:3u")?.eventType).toBe(3)
  })

  it("parseXtermOtherKey reads code 120 and ctrl, always as a press", () => {
    expect(parseXtermOtherKey("\x1b[27;5;120~")).toEqual({
      code: 120,
      modifiers: 5,
      eventType: 1,
      text: null,
    })
  })
})
