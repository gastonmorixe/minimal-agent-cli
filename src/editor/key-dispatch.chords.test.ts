/**
 * Every letter chord, in every encoding, with and without a modal overlay:
 * the letters a to z, times Ctrl and Alt, times the legacy byte (or the meta
 * prefix), kitty CSI-u and modifyOtherKeys, times overlay owned and not owned.
 *
 * - A chord in `BOUND_CHORDS` keeps its old effect (buffer, `editor.key`
 *   hook, abort-quit FSM, mode interrupt, clipboard) and the capture stack
 *   never sees it.
 * - Any other chord has no effect at all: no insert, no cursor move, no hook
 *   key, no submit. The capture stack sees its name once, on a press only.
 */

import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import { make } from "../editor-controller.fixtures.ts"
import type { EditorKeyPayload } from "../editor-controller.ts"
import { chordName } from "../input/key-codec.ts"
import { BOUND_CHORDS } from "./key-dispatch.ts"

type Encoding = "legacy" | "csi-u" | "modifyOtherKeys"
type Modifier = "ctrl" | "alt"

const ENCODINGS: Encoding[] = ["legacy", "csi-u", "modifyOtherKeys"]
const LETTERS = "abcdefghijklmnopqrstuvwxyz".split("")

/** The bytes of one press. `legacy` is the control byte (Ctrl) or the meta prefix (Alt). */
function bytesOf(modifier: Modifier, letter: string, encoding: Encoding): string {
  const code = letter.charCodeAt(0)
  const mods = modifier === "ctrl" ? 5 : 3
  if (encoding === "csi-u") return `\x1b[${code};${mods}u`
  if (encoding === "modifyOtherKeys") return `\x1b[27;${mods};${code}~`
  return modifier === "ctrl" ? String.fromCharCode(code - 0x60) : `\x1b${letter}`
}

/** What one press did, read from the editor. */
interface Seen {
  /** The names that the capture stack was offered. */
  stack: string[]
  /** The `editor.key` hook keys. */
  hooks: string[]
  submits: string[]
  interrupts: number
  clipboardReads: number
  fsm: string
  /** The buffer after the press and a typed `!` (the cursor starts at col 3 of `hello`). */
  text: string
}

/** A controller with probes on every effect. `owned`: a modal overlay owns the input line. */
function run(owned: boolean, bytes: string): Seen {
  const hooks = new Hooks()
  const hookKeys: string[] = []
  hooks.on<EditorKeyPayload>(
    "editor.key",
    (payload) => {
      hookKeys.push(payload.key)
    },
    { caller: "plugin" },
  )
  const h = make({ hooks, armedTickMs: 0, bareEscapeMs: 0 })
  const stack: string[] = []
  h.ctrl.captureStack().push("probe", (key) => {
    stack.push(key)
    return false
  })
  const submits: string[] = []
  h.ctrl.on("submit", (text) => submits.push(text))
  h.ctrl.on("quit", () => {})
  let interrupts = 0
  h.ctrl.setModeInterruptHandler(() => {
    interrupts++
  })
  let clipboardReads = 0
  h.ctrl.setClipboardPasteHandler(() => {
    clipboardReads++
    return "CLIP"
  })
  h.ctrl.start()
  h.stdin.send("hello")
  h.stdin.send("\x1b[D\x1b[D")
  if (owned) h.ctrl.openOverlay("test")
  // The setup keys are not part of the press: start every probe from zero.
  hookKeys.length = 0
  stack.length = 0
  h.stdin.send(bytes)
  const fsm = h.ctrl.fsmStateForTest().kind
  const afterPress = { stack: [...stack], hooks: [...hookKeys], interrupts, clipboardReads }
  if (!owned) h.stdin.send("!")
  const text = h.ctrl.buffer().toString()
  h.ctrl.stop()
  return { ...afterPress, submits, fsm, text }
}

/** A press that changed nothing. `text` is the buffer with a `!` typed at col 3. */
const NO_EFFECT = (owned: boolean): Seen => ({
  stack: [],
  hooks: [],
  submits: [],
  interrupts: 0,
  clipboardReads: 0,
  fsm: "idle",
  text: owned ? "" : "hel!lo",
})

/**
 * The effect of each bound chord when the editor owns the line. `dropped`
 * names the encodings where the chord has no branch today: Ctrl+R and Ctrl+V
 * exist as a byte only, so as CSI-u or modifyOtherKeys they are dropped (the
 * behavior from before the capture step, kept on purpose).
 */
const BOUND_EFFECT: Record<string, { effect: Partial<Seen>; dropped?: Encoding[] }> = {
  "Ctrl+A": { effect: { text: "!hello" } },
  "Ctrl+C": { effect: { fsm: "armed" } },
  "Ctrl+D": { effect: { text: "hel!o" } },
  "Ctrl+E": { effect: { text: "hello!" } },
  "Ctrl+K": { effect: { text: "hel!" } },
  "Ctrl+R": { effect: { hooks: ["Ctrl+R"] }, dropped: ["csi-u", "modifyOtherKeys"] },
  "Ctrl+U": { effect: { text: "!lo" } },
  "Ctrl+V": {
    effect: { clipboardReads: 1, text: "helCLIP!lo" },
    dropped: ["csi-u", "modifyOtherKeys"],
  },
  "Ctrl+W": { effect: { text: "!lo" } },
  "Alt+B": { effect: { text: "!hello" } },
  "Alt+F": { effect: { text: "hello!" } },
  "Alt+M": { effect: { interrupts: 1 } },
}

/**
 * While an overlay owns the line, the legacy control bytes are swallowed and
 * the CSI forms act on the hidden (empty) buffer. Only Ctrl+C (the FSM) and
 * Alt+M (the mode interrupt) still show.
 */
function ownedEffect(name: string): Partial<Seen> {
  if (name === "Ctrl+C") return { fsm: "armed" }
  if (name === "Alt+M") return { interrupts: 1 }
  return {}
}

/** The Ctrl letters whose byte is Backspace, Tab, LF or CR. They are other keys. */
const ALIAS_LETTERS = new Set(["h", "i", "j", "m"])

describe("BOUND_CHORDS is the set of chords with an editor action", () => {
  it("has one effect row for each bound chord, and none for another chord", () => {
    expect([...BOUND_CHORDS].sort()).toEqual(Object.keys(BOUND_EFFECT).sort())
  })

  it("holds only letter chords with a canonical name", () => {
    for (const name of BOUND_CHORDS) expect(name).toMatch(/^(Ctrl|Alt)\+[A-Z]$/)
  })
})

for (const owned of [false, true]) {
  for (const modifier of ["ctrl", "alt"] as const) {
    for (const encoding of ENCODINGS) {
      describe(`${modifier} ${encoding}, overlay ${owned ? "owned" : "not owned"}`, () => {
        for (const letter of LETTERS) {
          // The byte of Ctrl+H, I, J and M is Backspace, Tab, LF and CR: no chord.
          if (modifier === "ctrl" && encoding === "legacy" && ALIAS_LETTERS.has(letter)) continue
          const name = chordName(modifier, letter)
          const bytes = bytesOf(modifier, letter, encoding)
          const bound = BOUND_CHORDS.has(name)

          it(`${name}: ${bound ? "keeps its effect, the stack never sees it" : "does nothing, the stack sees it once"}`, () => {
            const got = run(owned, bytes)
            if (!bound) {
              expect(got).toEqual({ ...NO_EFFECT(owned), stack: [name] })
              return
            }
            const row = BOUND_EFFECT[name]
            const dropped = row?.dropped?.includes(encoding) === true
            const want = owned ? ownedEffect(name) : dropped ? {} : (row?.effect ?? {})
            expect(got).toEqual({ ...NO_EFFECT(owned), ...want })
          })
        }
      })
    }
  }
}

describe("a press that is not a press never reaches the stack", () => {
  const unbound = "\x1b[120;5:2u"
  it.each([
    ["repeat", "\x1b[120;5:2u"],
    ["release", "\x1b[120;5:3u"],
    ["Alt release", "\x1b[120;3:3u"],
  ])("%s of an unbound chord does nothing", (_name, bytes) => {
    for (const owned of [false, true]) {
      expect(run(owned, bytes)).toEqual(NO_EFFECT(owned))
    }
    expect(unbound).toContain("120")
  })

  it("Ctrl+Shift, Ctrl+Alt and Super+Ctrl are other chords: the stack never sees them", () => {
    for (const bytes of ["\x1b[120;6u", "\x1b[120;7u", "\x1b[120;13u", "\x1b[27;13;120~"]) {
      for (const owned of [false, true]) expect(run(owned, bytes).stack).toEqual([])
    }
  })
})

describe("the control bytes that are another key never reach the stack", () => {
  it.each([
    ["Backspace", "\x08"],
    ["Tab", "\x09"],
    ["LF", "\x0a"],
    ["CR", "\x0d"],
  ])("%s", (_name, bytes) => {
    expect(run(false, bytes).stack).toEqual([])
  })
})
