/**
 * Reply filter tests: the real `EditorController`, a fake stdin, and one fake
 * clock for the filter and the editor. The blocked event loop is tested in a
 * real PTY in `e2e/reply-filter-pty.e2e.test.ts`.
 */
import { describe, expect, test } from "bun:test"

import { FakeCompositor, FakeOutput, FakeTTYInput } from "../../editor-controller.fixtures.ts"
import { EditorController } from "../../editor-controller.ts"
import type { ProbeReply } from "./probe-types.ts"
import { createReplyFilter, type ReplyFilterTimers } from "./reply-filter.ts"

const STATUS = "\x1b]7501;?\x1b\\"
const NAME = "\x1bP>|iTerm2 3.7.11\x1b\\"
const FENCE = "\x1b[?62;4;52c"
const REPLIES = STATUS + NAME + FENCE
const ALL_REPLIES: ProbeReply[] = [
  { kind: "status", payload: "?" },
  { kind: "name", text: "iTerm2 3.7.11" },
  { kind: "fence" },
]
const PASTE_START = "\x1b[200~"
const PASTE_END = "\x1b[201~"

/** Timers in time order. Immediates run after each timer, as in the event loop. */
class FakeClock implements ReplyFilterTimers {
  now = 0
  /** False: immediates wait for `runImmediates`. */
  autoImmediates = true
  private nextId = 1
  private readonly timers = new Map<number, { at: number; cb: () => void }>()
  private immediates = new Map<number, () => void>()

  setTimeout = (cb: () => void, ms: number): unknown => {
    const id = this.nextId++
    this.timers.set(id, { at: this.now + ms, cb })
    return id
  }
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number)
  }
  setImmediate = (cb: () => void): unknown => {
    const id = this.nextId++
    this.immediates.set(id, cb)
    return id
  }
  clearImmediate = (handle: unknown): void => {
    this.immediates.delete(handle as number)
  }

  get pending(): number {
    return this.timers.size + this.immediates.size
  }
  /** One `setImmediate` phase: a callback that it adds runs in the next one. */
  runImmediates(): void {
    const batch = this.immediates
    this.immediates = new Map()
    for (const cb of batch.values()) cb()
  }
  advance(ms: number): void {
    const end = this.now + ms
    for (;;) {
      const due = [...this.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)
      const next = due[0]
      if (!next) break
      this.timers.delete(next[0])
      this.now = next[1].at
      next[1].cb()
      while (this.autoImmediates && this.immediates.size > 0) this.runImmediates()
    }
    this.now = end
  }
}

/** The real editor on a fake stdin, with the filter or with no filter. */
function setup(opts: { filter?: boolean } = {}) {
  const clock = new FakeClock()
  const stdin = new FakeTTYInput()
  const replies: ProbeReply[] = []
  const input =
    opts.filter === false
      ? (stdin as unknown as NodeJS.ReadStream)
      : createReplyFilter(stdin as unknown as NodeJS.ReadStream, {
          onReply: (r) => replies.push(r),
          timers: clock,
        })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor: new FakeCompositor() as any,
    stdin: input,
    output: new FakeOutput() as any,
    inputDebounceMs: 0,
    resizeDebounceMs: 0,
    nowFn: () => clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  /** What the editor gets, one item for each `data` event. */
  const events: string[] = []
  const submitted: string[] = []
  editor.on("submit", (text: string) => submitted.push(text))
  editor.start()
  const record = (chunk: string) => events.push(chunk)
  input.on("data", record)
  return {
    record,
    clock,
    stdin,
    input,
    editor,
    replies,
    events,
    submitted,
    bytes: () => events.join(""),
    text: () => editor.buffer().toString(),
  }
}

/** Send `input` in two parts, cut at `cut`, with `gapMs` between them. */
function sendCut(
  h: { clock: FakeClock; stdin: FakeTTYInput },
  input: string,
  cut: number,
  gapMs: number,
): void {
  h.stdin.send(input.slice(0, cut))
  h.clock.advance(gapMs)
  h.stdin.send(input.slice(cut))
  h.clock.advance(100)
}

describe("reply filter: no answer reaches the prompt", () => {
  // The cuts in the first 1 to 3 bytes of each reply (SPEC 6.3).
  const EARLY_CUTS = [
    1,
    2,
    3,
    STATUS.length + 1,
    STATUS.length + 2,
    STATUS.length + NAME.length + 1,
    STATUS.length + NAME.length + 2,
  ]

  for (const [gapMs, permitted] of [
    [0, []],
    [30, []],
    [80, EARLY_CUTS],
    [500, EARLY_CUTS],
  ] as const) {
    test(`three replies cut at each byte, ${gapMs} ms between the parts: ${permitted.length} of 39 leak`, () => {
      const leaks: number[] = []
      for (let cut = 1; cut < REPLIES.length; cut++) {
        const h = setup()
        sendCut(h, REPLIES, cut, gapMs)
        if (h.bytes() !== "" || h.text() !== "") leaks.push(cut)
        else expect(h.replies).toEqual(ALL_REPLIES)
        h.editor.stop()
      }
      expect(REPLIES.length - 1).toBe(39)
      expect(leaks).toEqual([...permitted])
    })
  }

  test("control: with no filter, the answers become typed text", () => {
    const h = setup({ filter: false })
    h.stdin.send(REPLIES)
    expect(h.text()).toBe("7501;?>|iTerm2 3.7.11")
    h.editor.stop()
  })
})

describe("reply filter: vectors 43 to 47", () => {
  test("43: a reply between two typed characters", () => {
    const h = setup()
    for (const chunk of ["h", STATUS, "i"]) h.stdin.send(chunk)
    expect(h.text()).toBe("hi")
    expect(h.replies).toEqual([{ kind: "status", payload: "?" }])
    h.editor.stop()
  })

  test("44: a reply in two reads", () => {
    const h = setup()
    h.stdin.send("\x1b]75")
    h.stdin.send("01;?\x1b\\")
    expect(h.bytes()).toBe("")
    expect(h.replies).toEqual([{ kind: "status", payload: "?" }])
    h.editor.stop()
  })

  test("45: DA1 first means no OSC 7501 support", () => {
    const h = setup()
    h.stdin.send("\x1b[?62;4c")
    expect(h.bytes()).toBe("")
    expect(h.replies).toEqual([{ kind: "fence" }])
    h.editor.stop()
  })

  test("46: a reply inside a paste is user data", () => {
    const h = setup()
    const paste = PASTE_START + STATUS + PASTE_END
    h.stdin.send(paste)
    expect(h.bytes()).toBe(paste)
    expect(h.replies).toEqual([])
    h.editor.stop()
  })

  test("47: an arrow key passes at once", () => {
    const h = setup()
    h.stdin.send("\x1b[A")
    expect(h.events).toEqual(["\x1b[A"])
    h.editor.stop()
  })
})

describe("reply filter: hold table", () => {
  const SHORT = ["\x1b", "\x1b]", "\x1b]7", "\x1bP", "\x1b["]
  const LONG = ["\x1b]75", "\x1b]750", "\x1b]7501", "\x1b]7501;", "\x1bP>"]
  const DROPPED = [
    "\x1b]7501;?",
    "\x1b]7501;?:states=idle",
    "\x1b]7501;?\x1b",
    "\x1bP>|",
    "\x1bP>|kitty(0.5",
    "\x1bP>|kitty\x1b",
    "\x1b[?",
    "\x1b[?62;4",
  ]

  for (const held of SHORT) {
    test(`${JSON.stringify(held)} goes to the editor after 50 ms`, () => {
      const h = setup()
      h.stdin.send(held)
      h.clock.advance(49)
      expect(h.events).toEqual([])
      h.clock.advance(1)
      expect(h.events).toEqual([held])
      h.editor.stop()
    })
  }

  for (const held of LONG) {
    test(`${JSON.stringify(held)} goes to the editor after 2 s`, () => {
      const h = setup()
      h.stdin.send(held)
      h.clock.advance(1_999)
      expect(h.events).toEqual([])
      h.clock.advance(1)
      expect(h.events).toEqual([held])
      h.editor.stop()
    })
  }

  for (const held of DROPPED) {
    test(`${JSON.stringify(held)} is dropped after 2 s`, () => {
      const h = setup()
      h.stdin.send(held)
      h.clock.advance(1_999)
      h.stdin.send("") // An empty read changes nothing.
      h.clock.advance(1)
      h.stdin.send("next")
      expect(h.events.join("")).toBe("next")
      expect(h.text()).toBe("next")
      h.editor.stop()
    })
  }

  test("more bytes of the same row do not make the hold longer", () => {
    const h = setup()
    h.stdin.send("\x1b]7501;?")
    h.clock.advance(1_500)
    h.stdin.send("abc")
    h.clock.advance(500)
    h.stdin.send("next")
    expect(h.text()).toBe("next")
    h.editor.stop()
  })

  test("a lone ESC is held only in the first 2 s", () => {
    const h = setup()
    h.clock.advance(2_000)
    h.stdin.send("\x1b")
    expect(h.events).toEqual(["\x1b"])
    h.editor.stop()
  })

  test("Option+], 7, 5, then text: nothing is lost", () => {
    const h = setup()
    for (const key of ["\x1b]", "7", "5", " ", "a", "p", "p", "l", "e", "s"]) {
      h.stdin.send(key)
      h.clock.advance(40)
    }
    expect(h.text()).toBe("75 apples")
    h.editor.stop()
  })

  test("bytes that stop the match go out at once, in order", () => {
    const h = setup()
    h.stdin.send("\x1b]75")
    h.stdin.send("x")
    expect(h.bytes()).toBe("\x1b]75x")
    h.stdin.send("\x1b[?2026")
    h.stdin.send(";1$y")
    expect(h.bytes()).toBe("\x1b]75x\x1b[?2026;1$y")
    expect(h.replies).toEqual([])
    h.editor.stop()
  })
})

describe("reply filter: one more read before the release (SPEC 6.3, item 10)", () => {
  for (const steps of [0, 1]) {
    test(`data after the timer and ${steps} immediate steps cancels the release`, () => {
      const h = setup()
      h.clock.autoImmediates = false
      h.stdin.send("\x1b]")
      h.clock.advance(50)
      for (let i = 0; i < steps; i++) h.clock.runImmediates()
      expect(h.events).toEqual([])
      h.stdin.send("7501;?\x1b\\")
      h.clock.runImmediates()
      h.clock.runImmediates()
      expect(h.events).toEqual([])
      expect(h.replies).toEqual([{ kind: "status", payload: "?" }])
      h.editor.stop()
    })
  }

  test("a read that keeps the same row after the timer starts a new hold", () => {
    const h = setup()
    h.clock.autoImmediates = false
    h.stdin.send("\x1b]")
    h.clock.advance(50)
    h.stdin.send("7")
    h.clock.runImmediates()
    h.clock.runImmediates()
    expect(h.events).toEqual([])
    h.clock.autoImmediates = true
    h.clock.advance(50)
    expect(h.events).toEqual(["\x1b]7"])
    h.editor.stop()
  })

  test("with no data, the release comes after two immediate steps", () => {
    const h = setup()
    h.clock.autoImmediates = false
    h.stdin.send("\x1b]")
    h.clock.advance(50)
    h.clock.runImmediates()
    expect(h.events).toEqual([])
    h.clock.runImmediates()
    expect(h.events).toEqual(["\x1b]"])
    h.editor.stop()
  })
})

describe("reply filter: paste", () => {
  const PASTE = `${PASTE_START}a${STATUS}b${PASTE_END}`

  for (const gapMs of [0, 30, 80]) {
    test(`a paste cut at each byte, ${gapMs} ms: the same text as with no filter, then the replies`, () => {
      for (let cut = 1; cut < PASTE.length; cut++) {
        const h = setup()
        sendCut(h, PASTE, cut, gapMs)
        expect(h.bytes()).toBe(PASTE)
        expect(h.replies).toEqual([])
        h.stdin.send(REPLIES)
        expect(h.bytes()).toBe(PASTE)
        expect(h.replies).toEqual(ALL_REPLIES)

        const bare = setup({ filter: false })
        sendCut(bare, PASTE, cut, gapMs)
        // With 30 ms, the filter joins a cut after the first ESC. The bare editor does not.
        if (!(cut === 1 && gapMs === 30)) expect(h.text()).toBe(bare.text())
        h.editor.stop()
        bare.editor.stop()
      }
    })
  }

  test("paste text goes to the editor at once, also a part of the end marker", () => {
    const h = setup()
    for (const chunk of [PASTE_START, "abc", "\x1b", "[20", "1~"]) h.stdin.send(chunk)
    expect(h.events).toEqual([PASTE_START, "abc", "\x1b", "[20", "1~"])
    h.stdin.send(REPLIES)
    expect(h.replies).toEqual(ALL_REPLIES)
    expect(h.text()).toBe("abc")
    h.editor.stop()
  })

  test("a paste with no end marker ends after 3 s with no byte", () => {
    const h = setup()
    h.stdin.send(`${PASTE_START}abc`)
    h.clock.advance(2_999)
    h.stdin.send("d")
    h.clock.advance(2_999)
    h.stdin.send(STATUS)
    expect(h.replies).toEqual([]) // Still in the paste.
    h.clock.advance(3_000)
    h.stdin.send(REPLIES)
    expect(h.replies).toEqual(ALL_REPLIES)
    expect(h.bytes()).toBe(`${PASTE_START}abcd${STATUS}`)
    h.editor.stop()
  })
})

describe("reply filter: limits and pass-through", () => {
  test("hello CR, the replies and x in one read: hello is submitted", () => {
    const h = setup()
    h.stdin.send(`hello\r${REPLIES}x`)
    expect(h.events).toEqual(["hello\r", "x"])
    expect(h.submitted).toEqual(["hello"])
    expect(h.text()).toBe("x")
    h.editor.stop()
  })

  test("a kitty reply, with BEL as the end and with more fields", () => {
    const h = setup()
    h.stdin.send("\x1b]7501;?:states=idle,working\x07\x1bP>|kitty(0.50.0)\x1b\\\x1b[?62;52;c")
    expect(h.bytes()).toBe("")
    expect(h.replies).toEqual([
      { kind: "status", payload: "?:states=idle,working" },
      { kind: "name", text: "kitty(0.50.0)" },
      { kind: "fence" },
    ])
    h.editor.stop()
  })

  test("512 bytes is a reply, and 513 bytes is not", () => {
    for (const [pad, isReply] of [
      ["a".repeat(506), true],
      ["a".repeat(507), false],
      // 506 bytes and 508 bytes in UTF-8.
      ["é".repeat(253), true],
      ["é".repeat(254), false],
    ] as const) {
      const reply = `\x1bP>|${pad}\x1b\\`
      for (const cut of [0, 300]) {
        const h = setup()
        sendCut(h, reply, cut, 10)
        expect(h.replies).toEqual(isReply ? [{ kind: "name", text: pad }] : [])
        expect(h.bytes()).toBe(isReply ? "" : reply)
        h.editor.stop()
      }
    }
  })

  test("with no DA1, the filter stays active", () => {
    const h = setup()
    h.stdin.send(STATUS)
    h.clock.advance(60_000)
    h.stdin.send(NAME)
    expect(h.bytes()).toBe("")
    expect(h.replies).toHaveLength(2)
    h.editor.stop()
  })

  test("after DA1, each read passes unchanged and no timer starts", () => {
    const h = setup()
    h.stdin.send(REPLIES)
    expect(h.clock.pending).toBe(0)
    const later = ["\x1b", STATUS, "\x1b]75", PASTE_START]
    for (const chunk of later) h.stdin.send(chunk)
    expect(h.events).toEqual(later)
    expect(h.replies).toEqual(ALL_REPLIES)
    h.editor.stop()
  })

  test("the editor controls the real stdin, and stop removes the listener and all timers", () => {
    const h = setup()
    expect(h.input.isTTY).toBe(true)
    expect(h.stdin.encoding).toBe("utf8")
    expect(h.stdin.resumed).toBe(true)
    expect(h.stdin.rawModes).toEqual([true])
    h.stdin.send("\x1b]75")
    expect(h.clock.pending).toBe(2) // The hold, and the 2 s window of a lone ESC.
    h.input.off("data", h.record)
    expect(h.stdin.listenerCount("data")).toBe(1)
    h.editor.stop()
    expect(h.clock.pending).toBe(0)
    expect(h.stdin.listenerCount("data")).toBe(0)
    expect(h.stdin.rawModes).toEqual([true, false])
    expect(h.stdin.resumed).toBe(false)
  })

  test("off stops all timers and drops the held bytes", () => {
    const clock = new FakeClock()
    const stdin = new FakeTTYInput()
    const input = createReplyFilter(stdin as unknown as NodeJS.ReadStream, {
      onReply: () => {},
      timers: clock,
    })
    const events: string[] = []
    const listener = (chunk: string) => events.push(chunk)
    input.on("data", listener)
    stdin.send(`${PASTE_START}x${PASTE_END}\x1b]75`)
    expect(clock.pending).toBe(2) // The hold, and the 2 s window of a lone ESC.
    input.off("data", listener)
    expect(clock.pending).toBe(0)
    expect(stdin.listenerCount("data")).toBe(0)
    clock.advance(5_000)
    expect(events).toEqual([`${PASTE_START}x${PASTE_END}`])
  })
})

test("a listener that stops the input gets nothing more from the same read", () => {
  const stdin = new FakeTTYInput()
  const replies: ProbeReply[] = []
  const input = createReplyFilter(stdin as never, {
    onReply: (r) => replies.push(r),
    timers: new FakeClock(),
  })
  const seen: string[] = []
  const stop = (chunk: string) => {
    seen.push(chunk)
    input.off("data", stop)
  }
  input.on("data", stop)
  stdin.emit("data", `exit\r${STATUS}more`)
  expect(seen).toEqual(["exit\r"])
  expect(replies).toEqual([])
})
