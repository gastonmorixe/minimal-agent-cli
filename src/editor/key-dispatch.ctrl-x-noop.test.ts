/**
 * Ctrl+X with no capture claim (no promotable call runs, so the promote
 * capture of `jobs/live-jobs-ui.ts` is not on the stack) must stay a silent
 * no-op in the editor in all three encodings: no insert, no newline, no
 * submit, no `editor.key` event, no queue-nav call. The promote behavior is
 * in `key-dispatch.promote.test.ts`. The rows
 * below also pin the neighbours that the key work must not break: Enter, bare
 * LF, Shift+Enter, Alt+Enter, Ctrl+C, Esc and bracketed paste.
 */

import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import { make } from "../editor-controller.fixtures.ts"
import type { EditorKeyPayload } from "../editor-controller.ts"

/** Every encoding of one Ctrl+X press that the codec names. */
const CTRL_X_FORMS: Array<[string, string]> = [
  ["legacy byte", "\x18"],
  ["kitty CSI-u", "\x1b[120;5u"],
  ["kitty CSI-u press", "\x1b[120;5:1u"],
  ["kitty CSI-u with CapsLock", "\x1b[120;69u"],
  ["kitty CSI-u with NumLock", "\x1b[120;133u"],
  ["modifyOtherKeys", "\x1b[27;5;120~"],
]

/** Ctrl+X look-alikes that are not the key. None of them may insert text either. */
const NOT_CTRL_X_FORMS: Array<[string, string]> = [
  ["kitty repeat", "\x1b[120;5:2u"],
  ["kitty release", "\x1b[120;5:3u"],
  ["Ctrl+Shift+X", "\x1b[120;6u"],
  ["Ctrl+Alt+X", "\x1b[120;7u"],
]

/** A controller with an `editor.key` recorder and a queue-nav recorder. */
function harness(opts: { nowFn?: () => number } = {}) {
  const hooks = new Hooks()
  const hookKeys: string[] = []
  hooks.on<EditorKeyPayload>(
    "editor.key",
    (payload) => {
      hookKeys.push(payload.key)
    },
    { caller: "plugin" },
  )
  const h = make({ hooks, armedTickMs: 0, bareEscapeMs: 0, ...opts })
  const navKeys: string[] = []
  h.ctrl.setQueueKeyHandler((key) => {
    navKeys.push(key)
    return { handled: false }
  })
  const submits: string[] = []
  const quits: unknown[] = []
  h.ctrl.on("submit", (text) => submits.push(text))
  h.ctrl.on("quit", (reason: unknown) => quits.push(reason))
  h.ctrl.start()
  return { ...h, hookKeys, navKeys, submits, quits }
}

describe("Ctrl+X is a no-op in the editor (no capture claims it)", () => {
  it.each(CTRL_X_FORMS)("%s: no insert, no newline, no submit", (_name, bytes) => {
    const h = harness()
    h.stdin.send(bytes)
    expect(h.ctrl.buffer().toString()).toBe("")
    expect(h.compositor.last().lines).toEqual(["> "])
    expect(h.submits).toEqual([])
    expect(h.quits).toEqual([])
    expect(h.ctrl.fsmStateForTest().kind).toBe("idle")
    h.ctrl.stop()
  })

  it.each(CTRL_X_FORMS)("%s: the typed text and the cursor stay as they are", (_name, bytes) => {
    const h = harness()
    h.stdin.send("abc")
    h.stdin.send(bytes)
    expect(h.ctrl.buffer().toString()).toBe("abc")
    expect(h.compositor.last().lines).toEqual(["> abc"])
    expect(h.compositor.last().cursor).toEqual({ row: 0, col: 5 })
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it.each(CTRL_X_FORMS)("%s: not an editor.key event and not a queue-nav key", (_name, bytes) => {
    const h = harness()
    h.stdin.send(bytes)
    expect(h.hookKeys).toEqual([])
    expect(h.navKeys).toEqual([])
    h.ctrl.stop()
  })

  it.each(NOT_CTRL_X_FORMS)("%s: also inserts nothing", (_name, bytes) => {
    const h = harness()
    h.stdin.send("abc")
    h.stdin.send(bytes)
    expect(h.ctrl.buffer().toString()).toBe("abc")
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it("\\x18 inside a chunk is dropped and the text around it stays whole", () => {
    const h = harness()
    h.stdin.send("abc\x18def")
    expect(h.ctrl.buffer().toString()).toBe("abcdef")
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it("a CSI split across two reads is still a no-op", () => {
    const h = harness()
    h.stdin.send("abc")
    h.stdin.send("\x1b[120;")
    h.stdin.send("5u")
    expect(h.ctrl.buffer().toString()).toBe("abc")
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it("Ctrl+X on a blank buffer does not clear the mode or touch the queue", () => {
    const h = harness()
    let cleared = 0
    h.ctrl.setModeClearHandler(() => {
      cleared++
    })
    for (const [, bytes] of CTRL_X_FORMS) h.stdin.send(bytes)
    expect(cleared).toBe(0)
    expect(h.navKeys).toEqual([])
    h.ctrl.stop()
  })

  it("Ctrl+X after typing still lets Enter submit the text", () => {
    const h = harness()
    h.stdin.send("hi\x18")
    h.stdin.send("\r")
    expect(h.submits).toEqual(["hi"])
    h.ctrl.stop()
  })
})

describe("Ctrl+X and the armed quit modal", () => {
  it("counts as engagement and dismisses the armed modal, like any other key", () => {
    const h = harness()
    h.stdin.send("\x03")
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    h.stdin.send("\x18")
    expect(h.ctrl.fsmStateForTest().kind).toBe("idle")
    expect(h.quits).toEqual([])
    h.ctrl.stop()
  })

  it("Ctrl+C, Ctrl+X, Ctrl+C does not force-quit (the key resets the escape hatch)", () => {
    const h = harness({ nowFn: () => 1000 })
    h.stdin.send("\x03")
    h.stdin.send("\x18")
    h.stdin.send("\x03")
    expect(h.quits).toEqual([])
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    h.ctrl.stop()
  })

  it("Ctrl+C, CSI Ctrl+X, Ctrl+C does not force-quit either", () => {
    const h = harness({ nowFn: () => 1000 })
    h.stdin.send("\x03")
    h.stdin.send("\x1b[120;5u")
    h.stdin.send("\x03")
    expect(h.quits).toEqual([])
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    h.ctrl.stop()
  })
})

describe("neighbour keys keep their meaning", () => {
  it("Enter submits the text", () => {
    const h = harness()
    h.stdin.send("hello")
    h.stdin.send("\r")
    expect(h.submits).toEqual(["hello"])
    h.ctrl.stop()
  })

  it("kitty and modifyOtherKeys Enter submit the text", () => {
    for (const enter of ["\x1b[13u", "\x1b[27;1;13~"]) {
      const h = harness()
      h.stdin.send("hello")
      h.stdin.send(enter)
      expect(h.submits).toEqual(["hello"])
      h.ctrl.stop()
    }
  })

  it("a bare LF (Shift+Enter in some terminals) inserts a newline and does not submit", () => {
    const h = harness()
    h.stdin.send("a")
    h.stdin.send("\n")
    h.stdin.send("b")
    expect(h.ctrl.buffer().toString()).toBe("a\nb")
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it("CRLF and LFCR in one read submit once", () => {
    for (const pair of ["\r\n", "\n\r"]) {
      const h = harness()
      h.stdin.send("hi")
      h.stdin.send(pair)
      expect(h.submits).toEqual(["hi"])
      h.ctrl.stop()
    }
  })

  it.each([
    ["Shift+Enter, kitty", "\x1b[13;2u"],
    ["Shift+Enter, modifyOtherKeys", "\x1b[27;2;13~"],
    ["Alt+Enter, meta prefix", "\x1b\r"],
    ["Alt+Enter, kitty", "\x1b[13;3u"],
    ["Alt+Enter, modifyOtherKeys", "\x1b[27;3;13~"],
  ])("%s inserts a newline and does not submit", (_name, bytes) => {
    const h = harness()
    h.stdin.send("a")
    h.stdin.send(bytes)
    h.stdin.send("b")
    expect(h.ctrl.buffer().toString()).toBe("a\nb")
    expect(h.submits).toEqual([])
    h.ctrl.stop()
  })

  it.each([
    ["byte", "\x03"],
    ["kitty", "\x1b[99;5u"],
    ["modifyOtherKeys", "\x1b[27;5;99~"],
  ])("Ctrl+C (%s) arms the quit modal and keeps the text", (_name, bytes) => {
    const h = harness()
    h.stdin.send("keep")
    h.stdin.send(bytes)
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    expect(h.ctrl.buffer().toString()).toBe("keep")
    expect(h.quits).toEqual([])
    h.ctrl.stop()
  })

  it.each([
    ["bare Esc", "\x1b"],
    ["kitty Esc", "\x1b[27u"],
    ["modifyOtherKeys Esc", "\x1b[27;1;27~"],
  ])("Esc (%s) dismisses the armed quit modal", async (_name, bytes) => {
    const h = harness()
    h.stdin.send("\x03")
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    h.stdin.send(bytes)
    // A bare Esc waits for the disambiguation timer (0 ms here).
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.ctrl.fsmStateForTest().kind).toBe("idle")
    expect(h.quits).toEqual([])
    h.ctrl.stop()
  })

  it("Ctrl+A, Ctrl+E and Ctrl+K keep their editing action next to Ctrl+X", () => {
    const h = harness()
    h.stdin.send("hello")
    h.stdin.send("\x01") // Ctrl+A: line start
    h.stdin.send("\x18")
    h.stdin.send("\x0b") // Ctrl+K: kill to line end
    expect(h.ctrl.buffer().toString()).toBe("")
    h.stdin.send("abc")
    h.stdin.send("\x1b[97;5u") // Ctrl+A, kitty
    h.stdin.send("\x1b[120;5u")
    h.stdin.send("\x1b[27;5;107~") // Ctrl+K, modifyOtherKeys
    expect(h.ctrl.buffer().toString()).toBe("")
    h.ctrl.stop()
  })
})

describe("\\x18 inside a bracketed paste is never a key", () => {
  it("is dropped as a C0 control by the paste sanitizer, with no key and no submit", () => {
    const h = harness()
    h.stdin.send("\x1b[200~a\x18b\x1b[201~")
    expect(h.ctrl.buffer().toString()).toBe("ab")
    expect(h.submits).toEqual([])
    expect(h.hookKeys).toEqual([])
    expect(h.navKeys).toEqual([])
    h.ctrl.stop()
  })

  it("keeps the paste text whole when the byte lands in a later chunk", () => {
    const h = harness()
    h.stdin.send("\x1b[200~one ")
    h.stdin.send("\x18two\x1b[201~")
    expect(h.ctrl.buffer().toString()).toBe("one two")
    expect(h.submits).toEqual([])
    expect(h.hookKeys).toEqual([])
    h.ctrl.stop()
  })

  it("does not turn a CSI-u Ctrl+X inside a paste into a key either", () => {
    const h = harness()
    h.stdin.send("\x1b[200~a\x1b[120;5ub\x1b[201~")
    expect(h.submits).toEqual([])
    expect(h.hookKeys).toEqual([])
    expect(h.navKeys).toEqual([])
    expect(h.ctrl.fsmStateForTest().kind).toBe("idle")
    h.ctrl.stop()
  })
})
