import { describe, expect, it } from "bun:test"

import {
  escapeLength,
  LatePastes,
  literalText,
  normalizeNav,
  panelSequence,
  takesEsc,
  takesKeys,
} from "./key-routes.ts"
import type { PanelKeys } from "./panel-mode.ts"

const overlay = (owned: boolean, keys?: PanelKeys | null) => ({
  isOverlayOwned: () => owned,
  ...(keys !== undefined && { panelKeys: () => keys }),
})

describe("which keys an overlay takes", () => {
  for (const [name, host, keys, esc] of [
    ["no overlay, no member", overlay(false), false, false],
    ["no overlay", overlay(false, null), false, false],
    ["modal, no member", overlay(true), true, true],
    ["modal", overlay(true, null), true, true],
    ["panel", overlay(true, "panel"), true, true],
    ["editor", overlay(true, "editor"), false, true],
    ["none", overlay(true, "none"), false, false],
  ] as const) {
    it(name, () => {
      expect(takesKeys(host)).toBe(keys)
      expect(takesEsc(host)).toBe(esc)
      expect(escapeLength(host, "\x1b\r")).toBe(name === "panel" ? 2 : keys ? 1 : 0)
      expect(escapeLength(host, "\x1b\r\na")).toBe(name === "panel" ? 3 : keys ? 1 : 0)
      expect(escapeLength(host, "\x1b\x1b[A")).toBe(esc ? 1 : 0)
      expect(escapeLength(host, "\x1b[A")).toBe(0)
    })
  }
})

describe("normalizeNav", () => {
  it("rewrites only the first key and keeps the rest of the read", () => {
    expect(normalizeNav("\x1bOAabc")).toBe("\x1b[Aabc")
    expect(normalizeNav("\x1b[57354u\x1b[57355u")).toBe("\x1b[5~\x1b[57355u")
  })

  it("keeps a key with a modifier, a release, a paste start and a part of a key", () => {
    for (const seq of [
      "\x1b[1;3D",
      "\x1b[1;1:3A",
      "\x1b[200~",
      "\x1b[",
      "\x1b[5",
      "\x1bO",
      "\x1bOP",
    ])
      expect(normalizeNav(seq)).toBe(seq)
  })
})

describe("panelSequence", () => {
  it("passes the keys that are not of the panel", () => {
    for (const seq of ["\x1b[Z", "\x1b[9;2u", "\x1bm", "\x1b[99;5u", "\x1b[27u", "\x1b[200~"])
      expect(panelSequence(seq)).toBe("pass")
  })

  it("gives no key for an unknown sequence and for a modifier key", () => {
    for (const seq of ["\x1b[15~", "\x1b[57441;2u", "\x1bx", "\x1b[97;5u"])
      expect(panelSequence(seq)).toEqual([])
  })
})

it("literalText gives one LF for each line end and drops control bytes", () => {
  expect(literalText("a\r\nb\n\rc\rd\n\ne\t\x07\x1bf")).toBe("a\nb\nc\nd\n\ne\tf")
})

it("LatePastes keeps a draft token until no panel hides the draft", () => {
  const late = new LatePastes()
  late.start(null)
  late.add("draft")
  late.start("editor")
  late.add("staged")
  expect(late.take("panel")).toEqual([])
  expect(late.take("editor")).toEqual(["staged"])
  expect(late.take("none")).toEqual(["draft"])
  expect(late.take(null)).toEqual([])
})
