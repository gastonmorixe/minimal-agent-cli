/**
 * The promote key in the editor (PROPOSAL 10.1, 10.2, 10.5) with the live
 * jobs UI on a fake core: every Ctrl+X form promotes a single promotable
 * call, two promotable calls open focus mode, and with no promotable call
 * the key is a no-op (no insert, no newline). Repeat and release never
 * promote. The armed quit modal and the escape hatch keep their rules.
 */

import { afterEach, describe, expect, it } from "bun:test"

import { DEFAULT_PROMOTE_KEY, parsePromoteKey } from "../config/terminal-config.ts"
import { make } from "../editor-controller.fixtures.ts"
import { type FakeCall, fakeCore, settle } from "../jobs/live-jobs.fixtures.ts"
import { LiveJobsUi } from "../jobs/live-jobs-ui.ts"
import { ToolCallTracker } from "../ui/status/tool-calls.ts"

const CTRL_X_FORMS: Array<[string, string]> = [
  ["legacy byte", "\x18"],
  ["kitty CSI-u", "\x1b[120;5u"],
  ["kitty CSI-u press", "\x1b[120;5:1u"],
  ["kitty CSI-u with CapsLock", "\x1b[120;69u"],
  ["kitty CSI-u with NumLock", "\x1b[120;133u"],
  ["modifyOtherKeys", "\x1b[27;5;120~"],
]

const NOT_PROMOTE_FORMS: Array<[string, string]> = [
  ["kitty repeat", "\x1b[120;5:2u"],
  ["kitty release", "\x1b[120;5:3u"],
  ["Ctrl+Shift+X", "\x1b[120;6u"],
  ["Ctrl+Alt+X", "\x1b[120;7u"],
  ["Alt+X", "\x1b[120;3u"],
]

let cleanup: Array<() => void> = []
afterEach(() => {
  for (const off of cleanup.splice(0)) off()
})

function harness(
  calls: FakeCall[],
  opts: { nowFn?: () => number; key?: ReturnType<typeof parsePromoteKey>["key"] } = {},
) {
  const fake = fakeCore({ calls })
  const tracker = new ToolCallTracker()
  const h = make({ armedTickMs: 0, bareEscapeMs: 0, ...(opts.nowFn ? { nowFn: opts.nowFn } : {}) })
  const submits: string[] = []
  const quits: unknown[] = []
  h.ctrl.on("submit", (text) => submits.push(text))
  h.ctrl.on("quit", (reason: unknown) => quits.push(reason))
  const ui = new LiveJobsUi({
    core: () => fake.core,
    tracker,
    captureStack: h.ctrl.captureStack(),
    promoteKey: opts.key === undefined ? DEFAULT_PROMOTE_KEY : opts.key,
    writeLines: () => {},
    columns: () => 100,
  })
  // The calls run: the tracker change makes the UI read core.runningCalls().
  for (const call of calls) tracker.start(call.callId, call.tool, { command: "npm test" })
  h.ctrl.start()
  cleanup.push(() => {
    ui.dispose()
    h.ctrl.stop()
  })
  return { ...h, fake, tracker, ui, submits, quits }
}

const ONE: FakeCall[] = [{ callId: "t1", tool: "Bash", promotable: true }]
const TWO: FakeCall[] = [
  { callId: "t1", tool: "Bash", promotable: true },
  { callId: "t2", tool: "Grep", promotable: true },
]

describe("one promotable call: the promote key promotes it", () => {
  it.each(CTRL_X_FORMS)("%s promotes once and leaves the buffer as is", async (_n, bytes) => {
    const h = harness(ONE)
    h.stdin.send("abc")
    h.stdin.send(bytes)
    await settle()
    expect(h.fake.promotes).toEqual(["t1"])
    expect(h.ctrl.buffer().toString()).toBe("abc")
    expect(h.submits).toEqual([])
  })

  it.each(NOT_PROMOTE_FORMS)("%s does not promote", async (_n, bytes) => {
    const h = harness(ONE)
    h.stdin.send(bytes)
    await settle()
    expect(h.fake.promotes).toEqual([])
  })

  it("\\x18 inside a chunk promotes once and the text stays whole", async () => {
    const h = harness(ONE)
    h.stdin.send("abc\x18def")
    await settle()
    expect(h.fake.promotes).toEqual(["t1"])
    expect(h.ctrl.buffer().toString()).toBe("abcdef")
  })

  it("a CSI split across two reads promotes once", async () => {
    const h = harness(ONE)
    h.stdin.send("\x1b[120;")
    h.stdin.send("5u")
    await settle()
    expect(h.fake.promotes).toEqual(["t1"])
  })

  it("\\x18 inside a bracketed paste never promotes", async () => {
    const h = harness(ONE)
    h.stdin.send("\x1b[200~a\x18b\x1b[201~")
    await settle()
    expect(h.fake.promotes).toEqual([])
  })

  it("the row gets the promotable flag from core", () => {
    const h = harness(ONE)
    expect(h.tracker.snapshot().running[0]?.promotable).toBe(true)
    expect(h.tracker.promoteLabel).toBe("ctrl+x")
  })
})

describe("no promotable call: the key is a no-op", () => {
  it.each(CTRL_X_FORMS)("%s inserts nothing and promotes nothing", async (_n, bytes) => {
    const h = harness([{ callId: "t1", tool: "Write", promotable: false }])
    h.stdin.send("abc")
    h.stdin.send(bytes)
    await settle()
    expect(h.fake.promotes).toEqual([])
    expect(h.ctrl.buffer().toString()).toBe("abc")
    expect(h.ctrl.captureStack().depth()).toBe(0)
  })

  it("a waiting call is not promotable", async () => {
    const h = harness([{ callId: "t1", tool: "Bash", promotable: true, phase: "waiting" }])
    h.stdin.send("\x18")
    await settle()
    expect(h.fake.promotes).toEqual([])
  })

  it("the capture goes when the call ends", async () => {
    const h = harness(ONE)
    expect(h.ctrl.captureStack().has("host:promote")).toBe(true)
    h.fake.calls.splice(0)
    h.tracker.end("t1")
    expect(h.ctrl.captureStack().has("host:promote")).toBe(false)
    h.stdin.send("\x18")
    await settle()
    expect(h.fake.promotes).toEqual([])
  })
})

describe("two promotable calls: focus mode", () => {
  it("the first press opens focus mode on the oldest call and promotes nothing", async () => {
    const h = harness(TWO)
    h.stdin.send("\x18")
    await settle()
    expect(h.fake.promotes).toEqual([])
    expect(h.tracker.focusId()).toBe("t1")
    expect(h.tracker.snapshot().focusId).toBe("t1")
  })

  it("Down moves the focus, then the key promotes the focused call", async () => {
    const h = harness(TWO)
    h.stdin.send("\x1b[120;5u")
    h.stdin.send("\x1b[B")
    expect(h.tracker.focusId()).toBe("t2")
    h.stdin.send("\x1b[A")
    h.stdin.send("\x1b[B")
    h.stdin.send("\x1b[27;5;120~")
    await settle()
    expect(h.fake.promotes).toEqual(["t2"])
    expect(h.tracker.focusId()).toBeNull()
  })

  it("Esc closes focus mode and does not abort or touch the buffer", async () => {
    const h = harness(TWO)
    h.stdin.send("hi")
    h.stdin.send("\x18")
    h.stdin.send("\x1b")
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(h.tracker.focusId()).toBeNull()
    expect(h.ctrl.buffer().toString()).toBe("hi")
    expect(h.fake.promotes).toEqual([])
  })

  it("typed letters and Enter still reach the editor in focus mode", () => {
    const h = harness(TWO)
    h.stdin.send("\x18")
    h.stdin.send("hello")
    h.stdin.send("\r")
    expect(h.submits).toEqual(["hello"])
  })

  it("focus mode closes by itself when no promotable call is left", () => {
    const h = harness(TWO)
    h.stdin.send("\x18")
    h.fake.calls.splice(0)
    h.tracker.end("t1")
    expect(h.tracker.focusId()).toBeNull()
  })
})

describe("the quit modal and the escape hatch keep their rules", () => {
  it("the key dismisses the armed modal, like any other key", () => {
    const h = harness(ONE)
    h.stdin.send("\x03")
    expect(h.ctrl.fsmStateForTest().kind).toBe("armed")
    h.stdin.send("\x18")
    expect(h.ctrl.fsmStateForTest().kind).toBe("idle")
  })

  it("Ctrl+C, Ctrl+X, Ctrl+C does not force-quit", () => {
    const h = harness(ONE, { nowFn: () => 1000 })
    h.stdin.send("\x03")
    h.stdin.send("\x18")
    h.stdin.send("\x03")
    expect(h.quits).toEqual([])
  })
})

describe("the configured key", () => {
  it('keys.promote = "ctrl+y" moves the action, and Ctrl+X does nothing', async () => {
    const h = harness(ONE, { key: parsePromoteKey("ctrl+y").key })
    h.stdin.send("\x18")
    await settle()
    expect(h.fake.promotes).toEqual([])
    h.stdin.send("\x19")
    await settle()
    expect(h.fake.promotes).toEqual(["t1"])
  })

  it('keys.promote = "alt+x": the meta prefix \\x1bx promotes', async () => {
    const h = harness(ONE, { key: parsePromoteKey("alt+x").key })
    h.stdin.send("\x1bx")
    await settle()
    expect(h.fake.promotes).toEqual(["t1"])
  })

  it("an empty keys.promote turns the key off and hides the hint", async () => {
    const h = harness(ONE, { key: parsePromoteKey("").key })
    h.stdin.send("\x18")
    await settle()
    expect(h.fake.promotes).toEqual([])
    expect(h.tracker.promoteLabel).toBeNull()
  })
})
