import { describe, expect, test } from "bun:test"
import { join } from "node:path"

import { FakeTerminal } from "../../test-utils/fake-terminal.ts"
import { oscPayloads, recordOsc } from "../../test-utils/osc-recorder.ts"
import { ALL, osc, setup, slotOf, TTY } from "../../test-utils/terminal-signals-bench.ts"
import { Compositor } from "../compositor.ts"
import { StdioInterceptor } from "../stdio-interceptor.ts"
import type { TerminalProbe } from "./probe-types.ts"
import { cliTerminalSignals } from "./terminal-signals.ts"

const PROBE = "\x1b]7501;?\x1b\\\x1b[>0q\x1b[c"
const CRASH = "state=error:app=minimal-agent:msg=Q2xvc2VkIHVuZXhwZWN0ZWRseQ=="

const b64 = (text: string | Uint8Array): string => Buffer.from(text).toString("base64")

/** Write one payload to an attached host. */
function tryPayload(code: number, payload: string) {
  const s = setup()
  const slot = slotOf(s, code)
  s.attach()
  const ok = slot.write(payload)
  return { ok, bytes: s.writes.join(""), warnings: s.warnings }
}

const kitty = (text: string, part = "title"): string => `i=ma:d=0:e=1:o=unfocused:p=${part};${text}`

/** The bytes that save a title before its first write. */
const OPEN: Record<number, string> = { 0: "\x1b[22;0t", 2: "\x1b[22;2t" }

describe("accepted payloads", () => {
  const cases: [number, string][] = [
    [0, "Fix login · Juan"],
    [2, "Fix login · Juan"],
    [2, "Año 日本 “x”"],
    [2, "4;1;50"],
    [7, "file://host.local/Users/user/My%20Project"],
    [7, "file://host/tmp/a%C3%B1o%3B100%25"],
    [7, "file:///tmp"],
    [9, "4;0;0"],
    [9, "4;3;0"],
    [9, "4;1;100"],
    [9, "Minimal Agent, Juan: Needs your answer"],
    [9, "Ñandú: 4;1;50"],
    [99, kitty("TWluaW1hbCBBZ2VudA==")],
    [99, "i=ma:d=1:e=1:o=unfocused:p=body;TmVlZHMgeW91ciBhbnN3ZXI="],
    [777, "notify;Minimal Agent, Juan;Finished"],
    [7501, "state=idle:app=minimal-agent:msg=UmVhZHk="],
    [7501, "state=blocked:kind=question:app=minimal-agent:msg=TmVlZHMgeW91ciBhbnN3ZXI="],
    [7501, "state=working:progress=40"],
    [7501, "state=clear"],
    [7501, CRASH],
  ]
  test.each(cases)("OSC %i: %s", (code, payload) => {
    const result = tryPayload(code, payload)
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([])
    expect(result.bytes).toBe((OPEN[code] ?? "") + osc(code, payload))
  })
})

describe("rejected payloads", () => {
  const escape = "\x1b]52;c;QUJD\x07"
  const samples: [number, string][] = [
    [0, "title@"],
    [2, "title@"],
    [7, "file:///tmp/@"],
    [9, "Text@"],
    [99, `${kitty("QUJD")}@`],
    [777, "notify;Title;Body@"],
    [7501, "state=idle:app=x@"],
  ]
  const bad = {
    ESC: "\x1b",
    BEL: "\x07",
    NUL: "\0",
    LF: "\n",
    CR: "\r",
    DEL: "\x7f",
    "C1 ST": "\x9c",
    "C1 CSI": "\x9b",
    "C1 OSC": "\x9d",
    "lone high surrogate": "\ud800",
    "lone low surrogate": "\udc00",
    "an OSC 52": escape,
    "an end and an OSC 52": `\x1b\\${escape}`,
  }
  for (const [code, template] of samples) {
    test.each(Object.entries(bad))(`OSC ${code} with %s`, (_name, text) => {
      for (const payload of [template.replace("@", text), text + template.replace("@", "")]) {
        const result = tryPayload(code, payload)
        expect(result.ok).toBe(false)
        expect(result.bytes).toBe("")
        expect(result.warnings).toHaveLength(1)
        expect(result.warnings[0]).not.toContain(payload)
      }
    })
  }

  const directions = [
    0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ].map((cp) => String.fromCodePoint(cp))

  test("each direction character, raw and encoded", () => {
    for (const mark of directions) {
      expect(tryPayload(0, `a${mark}b`).ok).toBe(false)
      expect(tryPayload(2, `a${mark}b`).ok).toBe(false)
      expect(tryPayload(9, `a${mark}b`).ok).toBe(false)
      expect(tryPayload(777, `notify;a${mark};b`).ok).toBe(false)
      expect(tryPayload(7, `file:///${encodeURIComponent(mark)}`).ok).toBe(false)
      expect(tryPayload(99, kitty(b64(mark))).ok).toBe(false)
      expect(tryPayload(7501, `state=idle:msg=${b64(mark)}`).ok).toBe(false)
      expect(tryPayload(7501, `state=idle:title=${b64(mark)}`).ok).toBe(false)
    }
  })

  const forms: [string, number, string][] = [
    ["an empty title", 2, ""],
    ["an empty title of the tab and the window", 0, ""],
    ["a relative path", 7, "file:tmp"],
    ["another scheme", 7, "http://host/tmp"],
    ["a host with a bad character", 7, "file://ho_st/tmp"],
    ["a host that ends with -", 7, "file://host-/tmp"],
    ["a raw space", 7, "file:///My Project"],
    ["lowercase hex", 7, "file:///a%c3%b1"],
    ["a cut percent code", 7, "file:///a%2"],
    ["percent bytes that are not UTF-8", 7, "file:///a%FF"],
    ["an encoded surrogate", 7, "file:///%ED%A0%80"],
    ["an encoded ESC", 7, "file:///a%1B%5D52"],
    ["an encoded C1", 7, "file:///a%C2%9B"],
    ["a query", 7, "file:///a?b"],
    ["an empty text", 9, ""],
    ["a percent of 101", 9, "4;1;101"],
    ["a percent with a zero before it", 9, "4;1;050"],
    ["a progress state of 5", 9, "4;5;0"],
    ["progress with no percent", 9, "4;3"],
    ["progress with text after it", 9, "4;1;50x"],
    ["a space before progress", 9, " 4;3;0"],
    ["a directory command", 9, "9;/tmp"],
    ["a numeric sub-command", 9, "12;x"],
    ["an OSC 99 with no o=unfocused", 99, "i=ma:d=0:e=1:p=title;QUJD"],
    ["an OSC 99 with an action", 99, "i=ma:a=report:d=0:e=1:o=unfocused:p=title;QUJD"],
    ["an OSC 99 close report", 99, "i=ma:c=1:d=0:e=1:o=unfocused:p=title;QUJD"],
    ["an OSC 99 query", 99, "i=ma:d=0:e=1:o=unfocused:p=?;QUJD"],
    ["an OSC 99 with no text", 99, kitty("")],
    ["an OSC 99 with no padding", 99, kitty("TWluaW1hbCBBZ2VudA")],
    ["an OSC 99 id of 33 characters", 99, `i=${"a".repeat(33)}:d=0:e=1:o=unfocused:p=title;QUJD`],
    ["a 777 with no body", 777, "notify;Title"],
    ["a 777 with an empty title", 777, "notify;;Body"],
    ["a 777 with one more field", 777, "notify;a;b;c"],
    ["a 777 with another command", 777, "precmd;a;b"],
    ["a 7501 query", 7501, "?"],
    ["an unknown state", 7501, "state=busy"],
    ["no state", 7501, "app=x:msg=QUJD"],
    ["a state that is not first", 7501, "app=x:state=idle"],
    ["a repeated state", 7501, "state=idle:state=done"],
    ["a repeated app", 7501, "state=idle:app=a:app=b"],
    ["a repeated msg", 7501, "state=idle:msg=QUJD:msg=QUJD"],
    ["a key with an uppercase letter", 7501, "state=idle:App=x"],
    ["an empty field", 7501, "state=idle:"],
    ["a field with no =", 7501, "state=idle:app"],
    ["a semicolon", 7501, "state=idle;app=x"],
    ["a msg with no padding", 7501, "state=idle:msg=UmVhZHk"],
    ["a msg with url base64", 7501, "state=idle:msg=__-_"],
    ["a msg with more text after the padding", 7501, "state=idle:msg=QQ==QQ=="],
    ["a msg with bits that are not used", 7501, "state=idle:msg=QR=="],
  ]
  test.each(forms)("%s", (_name, code, payload) => {
    const result = tryPayload(code, payload)
    expect(result.ok).toBe(false)
    expect(result.bytes).toBe("")
    expect(result.warnings).toHaveLength(1)
  })

  test("base64 that decodes to a control character or to bad UTF-8", () => {
    const hidden = [escape, "\x1b[2J", "a\x07", "a\nb", "a\x7f", "a\u009bb"].map((text) =>
      b64(text),
    )
    hidden.push(b64(Uint8Array.of(0xff, 0xfe)), b64(Uint8Array.of(0xed, 0xa0, 0x80)))
    for (const text of hidden) {
      expect(tryPayload(7501, `state=idle:msg=${text}`).ok).toBe(false)
      expect(tryPayload(7501, `state=idle:title=${text}`).ok).toBe(false)
      expect(tryPayload(99, kitty(text)).ok).toBe(false)
    }
  })

  test("the decoded limits of msg and title", () => {
    const record = (key: string, bytes: number) =>
      tryPayload(7501, `state=idle:${key}=${b64("a".repeat(bytes))}`).ok
    expect(record("msg", 2_048)).toBe(true)
    expect(record("msg", 2_049)).toBe(false)
    expect(record("title", 192)).toBe(true)
    expect(record("title", 193)).toBe(false)
  })

  test("the frame limit counts UTF-8 bytes of the full frame", () => {
    // ESC ] 2 ; and ESC \ are 6 bytes.
    expect(tryPayload(2, "a".repeat(4_090)).ok).toBe(true)
    expect(tryPayload(2, "a".repeat(4_091)).ok).toBe(false)
    expect(tryPayload(2, "ñ".repeat(2_045)).ok).toBe(true)
    expect(tryPayload(2, "ñ".repeat(2_046)).ok).toBe(false)
    expect(tryPayload(7501, `state=idle${":a=b".repeat(1_000_000)}`).ok).toBe(false)
  })

  test("a value that is not a string", () => {
    for (const value of [undefined, null, 4, {}, ["4;3;0"]]) {
      expect(tryPayload(9, value as unknown as string).ok).toBe(false)
    }
  })

  test("one warning for each plugin, and a broken warn function does not throw", () => {
    const s = setup()
    const a = s.plugin("a")
    const two = a.claim(2)
    const nine = a.claim(9)
    const other = s.plugin("b").claim(777)
    s.attach()
    expect([two?.write("\x1b"), two?.write("\x07"), nine?.write("")]).toEqual([false, false, false])
    expect(s.warnings).toHaveLength(1)
    expect(other?.write("x")).toBe(false)
    expect(s.warnings).toHaveLength(2)

    const broken = s.host.forPlugin("c", ALL, () => {
      throw new Error("log")
    })
    expect(broken.claim(99)?.write("x")).toBe(false)
  })

  test("a rejected payload does not change the kept state", () => {
    const s = setup()
    const slot = slotOf(s, 9)
    expect(slot.write("4;3;0")).toBe(true)
    expect(slot.write("4;9;0")).toBe(false)
    s.attach()
    expect(s.writes).toEqual([osc(9, "4;3;0")])
  })
})

describe("claim", () => {
  test("no permission or an unknown code gives null", () => {
    const s = setup()
    expect(s.plugin("p", ["ui:osc:9"]).claim(2)).toBeNull()
    expect(s.plugin("p", ["ui:osc:52", "ui:osc"]).claim(52)).toBeNull()
    expect(s.plugin("p", []).claim(9)).toBeNull()
  })

  test("the first claim wins, and the second gets a warning with the owner", () => {
    const s = setup()
    const first = s.plugin("first").claim(2)
    expect(s.plugin("second").claim(2)).toBeNull()
    expect(s.warnings).toHaveLength(1)
    expect(s.warnings[0]).toContain('"first"')
    first?.release()
    expect(s.plugin("second").claim(2)).not.toBeNull()
  })

  test("codes 0 and 2 set the same title, so they have one owner", () => {
    for (const [mine, other] of [
      [0, 2],
      [2, 0],
    ] as const) {
      const s = setup()
      const first = s.plugin("first").claim(mine)
      expect(s.plugin("second").claim(other)).toBeNull()
      expect(s.plugin("first").claim(other)).toBeNull()
      expect(s.warnings).toHaveLength(2)
      // The warning names the code that is owned, not the code of the claim.
      expect(s.warnings[0]).toContain(`OSC ${mine} is already claimed by plugin "first"`)
      first?.release()
      expect(s.plugin("second").claim(other)).not.toBeNull()
    }
  })

  test("release sends the reset one time, and an old slot cannot touch the new owner", () => {
    const s = setup()
    const old = slotOf(s, 9)
    s.attach()
    old.write("4;3;0")
    old.release()
    old.release()
    expect(s.writes).toEqual([osc(9, "4;3;0"), osc(9, "4;0;0")])
    const next = slotOf(s, 9)
    next.write("4;1;5")
    old.release()
    expect(old.write("4;3;0")).toBe(false)
    expect(next.write("4;1;6")).toBe(true)
    s.host.detach()
    expect(s.writes.slice(2)).toEqual([osc(9, "4;1;5"), osc(9, "4;1;6"), osc(9, "4;0;0")])
  })

  test("releasePlugin frees the codes and the probe listeners of one plugin", () => {
    const s = setup()
    const bad = s.plugin("bad")
    const title = bad.claim(2)
    title?.write("stale")
    bad.onProbe(() => {})
    const other = s.plugin("other").claim(9)
    s.host.releasePlugin("bad")
    expect(title?.write("late")).toBe(false)
    expect(s.host.wantsProbe(TTY)).toBe(false)
    other?.write("4;3;0")
    expect(s.plugin("good").claim(2)?.write("good")).toBe(true)
    s.attach()
    expect(s.writes).toEqual([osc(9, "4;3;0"), `\x1b[22;2t${osc(2, "good")}`])
    // After attach, it also sends the reset.
    s.host.releasePlugin("other")
    expect(s.writes.at(-1)).toBe(osc(9, "4;0;0"))
  })

  test("release with no written state sends nothing", () => {
    const s = setup()
    const slot = slotOf(s, 7501)
    s.attach()
    slot.release()
    s.host.detach()
    expect(s.writes).toEqual([])
  })
})

describe("attach", () => {
  test("it sends the last state of each slot, and drops an event", () => {
    const s = setup()
    const title = slotOf(s, 2)
    const nine = slotOf(s, 9)
    expect([title.write("one"), title.write("two"), nine.write("4;3;0")]).toEqual([
      true,
      true,
      true,
    ])
    expect(nine.write("Text")).toBe(false)
    expect(s.warnings).toEqual([])
    s.attach()
    expect(s.writes).toEqual([`\x1b[22;2t${osc(2, "two")}`, osc(9, "4;3;0")])
  })

  const refused: [string, NodeJS.ProcessEnv, boolean][] = [
    ["no terminal", { TERM: "xterm" }, false],
    ["no TERM", {}, true],
    ["an empty TERM", { TERM: "" }, true],
    ["dumb", { TERM: "dumb" }, true],
    ["linux", { TERM: "linux" }, true],
    ["STY", { TERM: "xterm", STY: "1.pts" }, true],
    ["screen with no TMUX", { TERM: "screen-256color" }, true],
  ]
  test.each(refused)("no byte and no listener with %s", (_name, env, isTTY) => {
    const s = setup()
    const slot = slotOf(s, 7501, { crash: CRASH })
    s.plugin().onProbe(() => {})
    expect(s.host.wantsProbe({ env, isTTY })).toBe(false)
    s.attach({ env: env as typeof TTY.env, isTTY })
    expect(slot.write("state=idle")).toBe(true)
    s.host.detach({ crash: true })
    expect(s.writes).toEqual([])
    expect(s.events.list).toEqual([])
  })

  test("screen in tmux is permitted", () => {
    const s = setup()
    slotOf(s, 9).write("4;3;0")
    s.attach({ env: { TERM: "screen-256color", TMUX: "/tmp/x" } as typeof TTY.env, isTTY: true })
    expect(s.writes).toHaveLength(1)
  })

  test("a second attach does nothing", () => {
    const s = setup()
    slotOf(s, 9).write("4;3;0")
    s.attach()
    s.attach()
    expect(s.writes).toHaveLength(1)
    expect(s.events.list).toHaveLength(4)
  })

  test("equal payloads are not dropped, and the title is saved one time", () => {
    const s = setup()
    const slot = slotOf(s, 2)
    s.attach()
    slot.write("x")
    slot.write("x")
    expect(s.writes).toEqual([`\x1b[22;2t${osc(2, "x")}`, osc(2, "x")])
  })
})

describe("probe", () => {
  test("it goes out after the states, in one write, only if a plugin asked", () => {
    const quiet = setup()
    expect(quiet.host.wantsProbe(TTY)).toBe(false)
    quiet.attach()
    expect(quiet.writes).toEqual([])

    const s = setup()
    slotOf(s, 7501).write("state=idle")
    s.plugin().onProbe(() => {})
    expect(s.host.wantsProbe(TTY)).toBe(true)
    s.attach()
    expect(s.writes).toEqual([osc(7501, "state=idle"), PROBE])
  })

  test("no probe if wantsProbe was false when the caller asked", () => {
    const s = setup()
    expect(s.host.wantsProbe(TTY)).toBe(false)
    s.plugin().onProbe(() => {})
    s.attach()
    expect(s.writes).toEqual([])
  })

  test("each reply reports, and the fence stops the timer", () => {
    const s = setup()
    const seen: TerminalProbe[] = []
    s.plugin().onProbe((probe) => seen.push(probe))
    s.attach()
    expect([...s.timers].map((timer) => timer.ms)).toEqual([2_000])
    s.host.onReply({ kind: "status", payload: "?" })
    s.host.onReply({ kind: "name", text: "iTerm2 3.7.11" })
    s.host.onReply({ kind: "fence" })
    expect(s.timers.size).toBe(0)
    expect(seen).toEqual([
      { settled: false, name: null, status: "?" },
      { settled: false, name: "iTerm2 3.7.11", status: "?" },
      { settled: true, name: "iTerm2 3.7.11", status: "?" },
    ])
  })

  test("settled after the time limit, and a late reply reports again", () => {
    const s = setup()
    const seen: TerminalProbe[] = []
    s.plugin().onProbe((probe) => seen.push(probe))
    s.attach()
    s.runTimers()
    s.host.onReply({ kind: "status", payload: "?" })
    s.host.onReply({ kind: "fence" })
    expect(seen).toEqual([
      { settled: true, name: null, status: null },
      { settled: true, name: null, status: "?" },
    ])
  })

  test("a listener that throws stops no other, and a removed one does not run", () => {
    const s = setup()
    let good = 0
    let removed = 0
    s.plugin("bad").onProbe(() => {
      throw new Error("x")
    })
    s.plugin().onProbe(() => good++)
    s.plugin().onProbe(() => removed++)()
    s.attach()
    s.host.onReply({ kind: "fence" })
    expect([good, removed, s.warnings.length]).toEqual([1, 0, 1])
  })

  test("a late listener gets the present result", async () => {
    const s = setup()
    s.plugin().onProbe(() => {})
    s.attach()
    s.host.onReply({ kind: "fence" })
    const seen: TerminalProbe[] = []
    s.plugin().onProbe((probe) => seen.push(probe))
    expect(seen).toEqual([])
    await Promise.resolve()
    expect(seen).toEqual([{ settled: true, name: null, status: null }])
  })

  test("detach stops the timer, and a later reply reports nothing", () => {
    const s = setup()
    let calls = 0
    s.plugin().onProbe(() => calls++)
    s.attach()
    s.host.detach()
    s.host.onReply({ kind: "fence" })
    expect([s.timers.size, calls]).toEqual([0, 0])
  })
})

describe("cleanup", () => {
  const RESETS = [
    osc(9, "4;0;0"),
    osc(7501, "state=clear"),
    osc(7, "file:///start"),
    `${osc(2, "")}\x1b[23;2t`,
  ]
  function full(crash?: string) {
    const s = setup()
    const slots = new Map([2, 7, 9, 99, 777].map((code) => [code, slotOf(s, code)]))
    slots.set(7501, slotOf(s, 7501, crash === undefined ? undefined : { crash }))
    s.attach()
    slots.get(2)?.write("title")
    slots.get(7)?.write("file:///start")
    slots.get(7)?.write("file:///later")
    slots.get(9)?.write("4;3;0")
    slots.get(99)?.write(kitty("QUJD"))
    slots.get(777)?.write("notify;a;b")
    slots.get(7501)?.write("state=working")
    s.writes.length = 0
    return { ...s, slots }
  }

  test("each reset one time, in order, and OSC 7 gets its first payload", () => {
    const s = full()
    s.host.detach()
    s.host.detach()
    s.events.emit("exit")
    expect(s.writes).toEqual(RESETS)
    expect(s.events.list).toEqual([])
  })

  test("the reset of code 0 is the last one, as the reset of code 2", () => {
    const s = setup()
    const title = slotOf(s, 0)
    const others = [7, 9, 7501].map((code) => slotOf(s, code))
    s.attach()
    title.write("title")
    for (const [at, payload] of ["file:///start", "4;3;0", "state=working"].entries()) {
      others[at]?.write(payload)
    }
    s.writes.length = 0
    s.host.detach()
    expect(s.writes).toEqual([...RESETS.slice(0, -1), `${osc(0, "")}\x1b[23;0t`])
  })

  test("no reset for a code that was not written, or that had only a text", () => {
    const s = setup()
    const nine = slotOf(s, 9)
    slotOf(s, 2)
    s.attach()
    nine.write("Text")
    s.host.detach()
    expect(s.writes).toEqual([osc(9, "Text")])
  })

  test("a write after detach sends nothing", () => {
    const s = full()
    s.host.detach()
    expect([...s.slots.values()].map((slot) => slot.write("state=idle"))).not.toContain(true)
    expect(s.slots.get(9)?.write("4;3;0")).toBe(false)
    s.slots.get(9)?.release()
    s.events.emit("SIGCONT")
    expect(s.writes).toEqual(RESETS)
  })

  test("code 0 saves and restores the title of the tab and of the window", () => {
    const title = `\x1b[22;0t${osc(0, "x")}`
    const reset = `${osc(0, "")}\x1b[23;0t`
    const ends: ((s: ReturnType<typeof setup>) => void)[] = [
      (s) => s.host.detach(),
      (s) => s.host.detach({ crash: true }),
      (s) => s.events.emit("exit"),
      (s) => {
        s.events.emit("SIGHUP")
        s.events.emit("exit")
      },
      (s) => s.host.releasePlugin("p"),
    ]
    for (const end of ends) {
      const s = setup()
      const slot = slotOf(s, 0)
      s.attach()
      slot.write("x")
      slot.write("y")
      end(s)
      expect(s.writes).toEqual([title, osc(0, "y"), reset])
    }
  })

  test("a new attach after detach saves the title again and has its own cleanup", () => {
    const s = setup()
    slotOf(s, 2).write("x")
    const cycle = [`\x1b[22;2t${osc(2, "x")}`, `${osc(2, "")}\x1b[23;2t`]
    s.attach()
    s.host.detach()
    s.attach()
    s.host.detach()
    expect(s.writes).toEqual([...cycle, ...cycle])
  })

  test("a crash sends the crash record after the resets", () => {
    const s = full(CRASH)
    s.host.detach({ crash: true })
    expect(s.writes).toEqual([...RESETS, osc(7501, CRASH)])
  })

  test("the exit listener knows about an uncaught error", () => {
    const crashed = full(CRASH)
    crashed.events.emit("uncaughtExceptionMonitor")
    expect(crashed.writes).toEqual([])
    crashed.events.emit("exit")
    expect(crashed.writes).toEqual([...RESETS, osc(7501, CRASH)])

    const normal = full(CRASH)
    normal.events.emit("exit")
    expect(normal.writes).toEqual(RESETS)
  })

  test("a new attach forgets the crash of the last one", () => {
    const s = setup()
    const slot = slotOf(s, 7501, { crash: CRASH })
    s.attach()
    slot.write("state=working")
    s.events.emit("uncaughtExceptionMonitor")
    s.events.emit("exit")
    expect(s.writes.at(-1)).toBe(osc(7501, CRASH))
    s.attach()
    s.events.emit("exit")
    expect(s.writes.at(-1)).toBe(osc(7501, "state=clear"))
  })

  test("after SIGHUP only the exit writes, and it sends each reset that is due", () => {
    const s = setup()
    const title = slotOf(s, 2)
    const bar = slotOf(s, 9)
    const status = slotOf(s, 7501)
    s.attach()
    bar.write("4;3;0")
    status.write("state=working")
    s.events.emit("SIGHUP")
    const before = s.writes.length
    bar.write("4;3;0")
    title.write("never written")
    expect(slotOf(s, 777).write("notify;a;b")).toBe(false)
    s.events.emit("SIGCONT")
    // A plugin can release its slots while the exit guards run.
    status.release()
    expect(s.writes).toHaveLength(before)
    s.events.emit("exit")
    expect(s.writes.slice(before)).toEqual([osc(9, "4;0;0"), osc(7501, "state=clear")])
    expect(s.events.list).toEqual([])
  })

  test("it runs before an exit listener that was added earlier", () => {
    const s = setup()
    const order: string[] = []
    s.events.on("exit", () => order.push(`plugin after ${s.writes.length} writes`))
    const slot = slotOf(s, 9)
    s.attach()
    slot.write("4;3;0")
    s.events.emit("exit")
    expect(order).toEqual(["plugin after 2 writes"])
  })

  test("a crash record with no 7501 state is not sent", () => {
    const s = setup()
    slotOf(s, 7501, { crash: CRASH })
    s.attach()
    s.host.detach({ crash: true })
    expect(s.writes).toEqual([])
  })

  test("a bad crash payload is ignored with a warning, and the slot operates", () => {
    for (const crash of [
      "state=error:msg=G10=",
      "state=error\x1b\\",
      "state=error:app=a:app=b",
      "",
    ]) {
      const s = full(crash)
      expect(s.warnings).toHaveLength(1)
      if (crash !== "") expect(s.warnings[0]).not.toContain(crash)
      s.host.detach({ crash: true })
      expect(s.writes).toEqual(RESETS)
    }
  })

  test("a crash payload for code 2 is ignored with a warning", () => {
    const s = setup()
    const slot = slotOf(s, 2, { crash: "Crashed" })
    expect(s.warnings).toHaveLength(1)
    s.attach()
    expect(slot.write("x")).toBe(true)
    s.host.detach({ crash: true })
    expect(s.writes.join("")).not.toContain("Crashed")
  })

  test("a write function that throws stops nothing", () => {
    const s = setup()
    const nine = slotOf(s, 9)
    const status = slotOf(s, 7501, { crash: CRASH })
    let calls = 0
    s.plugin().onProbe(() => {})
    s.host.attach({
      ...TTY,
      write: () => {
        calls++
        throw new Error("EPIPE")
      },
    })
    expect(nine.write("4;3;0")).toBe(false)
    expect(status.write("state=working")).toBe(false)
    s.host.detach({ crash: true })
    // The probe, two states, two resets and the crash record.
    expect(calls).toBe(6)
  })

  test("SIGCONT sends the last states again, and never an event", () => {
    const s = full()
    s.events.emit("SIGCONT")
    expect(s.writes).toEqual([
      osc(2, "title"),
      osc(7, "file:///later") + osc(7501, "state=working"),
      osc(9, "4;3;0"),
    ])
  })
})

test("the singleton is one object", () => {
  expect(cliTerminalSignals()).toBe(cliTerminalSignals())
})

describe("order with screen frames", () => {
  // An escape that is open at the end of the text.
  const OPEN_ESCAPE = /\x1b(?:\][^\x07\x1b]*\x1b?|\[[0-?]*[ -/]*)?$/
  const isInside = (before: string): boolean =>
    before.lastIndexOf("\x1b[?2026h") > before.lastIndexOf("\x1b[?2026l") ||
    OPEN_ESCAPE.test(before)

  function runScreen(withSignals: boolean) {
    const chunks: { text: string; signal: boolean }[] = []
    let signal = false
    const stdout = {
      write: (chunk: string | Uint8Array): boolean => {
        chunks.push({ text: String(chunk), signal })
        return true
      },
    }
    const stderr = { write: stdout.write }
    const compositor = new Compositor({
      syncOutput: true,
      output: {
        isTTY: true,
        columns: 40,
        rows: 12,
        write: (text) => interceptor.rawStdoutWrite(text),
      },
    })
    const interceptor: StdioInterceptor = new StdioInterceptor(compositor, { stdout, stderr })
    const s = setup()
    const title = slotOf(s, 2)
    const bar = slotOf(s, 9)
    const status = slotOf(s, 7501)
    let step = 0
    const send = (): void => {
      if (!withSignals) return
      signal = true
      title.write(`title ${step}`)
      bar.write(`4;1;${step % 100}`)
      status.write("state=working:msg=V29ya2luZw==")
      signal = false
      step++
    }

    interceptor.install()
    try {
      if (withSignals) {
        s.host.attach({ ...TTY, write: (text) => interceptor.rawStdoutWrite(text) })
      }
      compositor.mount()
      const parts = [
        "hello ",
        "\x1b[3",
        "1mred",
        "\x1b[0m\n",
        "\x1b]8;;http://x",
        "\x07link\n",
        "日本\n",
      ]
      for (let round = 0; round < 6; round++) {
        compositor.setLiveArea([`status ${round}`, "> typed"], { row: 1, col: 7 })
        send()
        for (const part of parts) {
          // Both paths of the program: a stream chunk and a stray stdout write.
          if (round % 2 === 0) compositor.writeStream(part)
          else stdout.write(part)
          send()
        }
      }
      compositor.unmount()
      signal = true
      s.host.detach()
      signal = false
    } finally {
      interceptor.uninstall()
    }
    return chunks
  }

  test("no signal goes inside a frame or an open escape, and the screen is the same", () => {
    const chunks = runScreen(true)
    let before = ""
    let signals = 0
    for (const chunk of chunks) {
      if (chunk.signal) {
        signals++
        expect(isInside(before)).toBe(false)
      }
      before += chunk.text
    }
    expect(signals).toBeGreaterThan(100)
    const log = recordOsc(before)
    expect(log.broken).toEqual([])
    expect(oscPayloads(log, 7501).at(-1)).toBe("state=clear")

    const screen = (list: { text: string }[]) => {
      const term = new FakeTerminal({ cols: 40, rows: 12 })
      for (const chunk of list) term.feed(chunk.text)
      return { text: term.fullText(), cursor: term.cursor() }
    }
    const plain = screen(runScreen(false))
    expect(plain.text).toContain("hello red")
    expect(screen(chunks)).toEqual(plain)
  })

  test("the check finds a signal inside a frame", () => {
    expect(isInside("\x1b[?2026h text")).toBe(true)
    expect(isInside("text \x1b]8;;http://x")).toBe(true)
    expect(isInside("text \x1b[3")).toBe(true)
    expect(isInside("\x1b[?2026h text \x1b[?2026l")).toBe(false)
  })
})

describe("real process", () => {
  const MODULE = join(import.meta.dir, "terminal-signals.ts")
  const RESETS = osc(9, "4;0;0") + osc(7501, "state=clear") + `${osc(2, "")}\x1b[23;2t`

  async function runChild(end: string, signal?: NodeJS.Signals) {
    const source = `
      import { cliTerminalSignals } from ${JSON.stringify(MODULE)}
      process.on("exit", () => process.stdout.write("[plugin exit]"))
      const host = cliTerminalSignals()
      const terminal = host.forPlugin("p", ["ui:osc:2", "ui:osc:9", "ui:osc:7501"], () => {})
      const title = terminal.claim(2)
      const bar = terminal.claim(9)
      const status = terminal.claim(7501, { crash: ${JSON.stringify(CRASH)} })
      process.on("SIGTERM", () => process.exit(143))
      host.attach({ env: { TERM: "xterm" }, isTTY: true, write: (s) => process.stdout.write(s) })
      title.write("x")
      bar.write("4;3;0")
      status.write("state=working")
      process.stdout.write("[ready]")
      ${end}
    `
    const child = Bun.spawn([process.execPath, "-e", source], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      killSignal: "SIGKILL",
    })
    let output = ""
    const decoder = new TextDecoder()
    for await (const bytes of child.stdout) {
      const ready = output.includes("[ready]")
      output += decoder.decode(bytes, { stream: true })
      if (signal !== undefined && !ready && output.includes("[ready]")) child.kill(signal)
    }
    return { code: await child.exited, tail: output.split("[ready]")[1] }
  }

  test("a normal end and process.exit send the resets before the exit work of a plugin", async () => {
    expect(await runChild("")).toEqual({ code: 0, tail: `${RESETS}[plugin exit]` })
    expect(await runChild("process.exit(3)")).toEqual({ code: 3, tail: `${RESETS}[plugin exit]` })
  })

  test("SIGTERM sends the resets", async () => {
    const result = await runChild("setInterval(() => {}, 1000)", "SIGTERM")
    expect(result).toEqual({ code: 143, tail: `${RESETS}[plugin exit]` })
  })

  test("an uncaught error sends the resets and the crash record", async () => {
    const result = await runChild(`setTimeout(() => { throw new Error("x") }, 1)`)
    expect(result.code).not.toBe(0)
    expect(result.tail).toBe(`${RESETS}${osc(7501, CRASH)}[plugin exit]`)
  })
})
