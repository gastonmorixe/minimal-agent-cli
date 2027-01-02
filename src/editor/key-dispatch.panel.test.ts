/**
 * The key routes of a panel overlay, with a fake host: where each key goes in
 * the key modes `panel`, `editor` and `none`, and with no panel.
 */

import { describe, expect, it } from "bun:test"

import { EscapeHatch } from "../bus/abort-quit-fsm.ts"
import { EditorBuffer } from "../input/editor-buffer.ts"
import { InputCaptureStack } from "../input/input-capture-stack.ts"
import { PasteHookRegistry } from "../paste/paste-hooks.ts"
import { EditorKeyDispatcher, type KeyDispatchHost } from "./key-dispatch.ts"
import type { PanelKeys } from "./panel-mode.ts"

const DRAFT = "one two\nthree four"

interface Setup {
  keys?: PanelKeys | null
  /** An overlay is open. Default: true when `keys` has a mode. */
  owned?: boolean
  text?: string
  halt?: (key: string) => boolean
  clipboard?: string | null
}

function setup(opts: Setup = {}) {
  const buf = new EditorBuffer()
  const put = (text: string) => {
    buf.clear()
    text.split("\n").forEach((line, i) => {
      if (i > 0) buf.newline()
      buf.insert(line)
    })
  }
  put(opts.text ?? DRAFT)
  const state = {
    keys: opts.keys ?? null,
    owned: opts.owned ?? (opts.keys !== undefined && opts.keys !== null),
    now: 1000,
  }
  const hook: string[] = []
  const pasted: (string | undefined)[] = []
  const queue: string[] = []
  const fsm: string[] = []
  const calls: string[] = []
  const timers = new Map<number, { cb: () => void; ms: number }>()
  let nextTimer = 1
  const pasteHooks = new PasteHookRegistry()
  const onKey: { run: (key: string) => void } = { run: () => {} }
  const host: KeyDispatchHost = {
    buf,
    escapeHatch: new EscapeHatch(),
    captureStack: new InputCaptureStack(),
    fsmKind: () => "idle",
    feedFsm: (input) => fsm.push(input.kind),
    now: () => state.now,
    forceQuitEscapeHatch: () => calls.push("force-quit"),
    dispatchKeyHook: (key, extra) => {
      hook.push(key)
      if (key === "Paste") pasted.push(extra?.text)
      onKey.run(key)
      return opts.halt?.(key) ?? false
    },
    tryQueueNav: (key) => {
      queue.push(key)
      return false
    },
    isOverlayOwned: () => state.owned,
    panelKeys: () => state.keys,
    escapePending: () => calls.push("escape-pending"),
    cycleForward: () => calls.push("cycle-forward"),
    cycleBackward: () => calls.push("cycle-backward"),
    modeInterrupt: () => calls.push("mode-interrupt"),
    modeClear: () => calls.push("mode-clear"),
    clipboardPasteText: () => opts.clipboard ?? null,
    pasteHooks: () => pasteHooks,
    setPasteStatus: () => {},
    moveUpVisual: () => buf.moveUp(),
    moveDownVisual: () => buf.moveDown(),
    toggleShowHidden: () => calls.push("show-hidden"),
    submit: () => calls.push("submit"),
    repaint: () => {},
    isStarted: () => true,
  }
  const keys = new EditorKeyDispatcher(host, {
    bareEscapeMs: 20,
    doubleEscapeMs: 500,
    pasteCoalesceMs: 0,
    pasteIdleMs: 3000,
    setTimeout: (cb, ms) => {
      const id = nextTimer++
      timers.set(id, { cb, ms })
      return id
    },
    clearTimeout: (id) => {
      timers.delete(id as number)
    },
  })
  /** Run the waiting timers of `ms`. */
  const fire = (ms: number) => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms !== ms) continue
      timers.delete(id)
      timer.cb()
    }
  }
  const waits = (ms: number) => [...timers.values()].some((timer) => timer.ms === ms)
  const at = () => [buf.row, buf.col]
  return {
    buf,
    put,
    state,
    hook,
    pasted,
    queue,
    fsm,
    calls,
    pasteHooks,
    onKey,
    keys,
    fire,
    waits,
    at,
    send: (bytes: string) => keys.onData(bytes),
  }
}

type Row = readonly [name: string, bytes: string, hook: readonly string[]]

/** Each key that a panel sends to the hook, in each encoding. */
const NAV: readonly Row[] = [
  ["Up CSI", "\x1b[A", ["ArrowUp"]],
  ["Down CSI", "\x1b[B", ["ArrowDown"]],
  ["Right CSI", "\x1b[C", ["ArrowRight"]],
  ["Left CSI", "\x1b[D", ["ArrowLeft"]],
  ["Up SS3", "\x1bOA", ["ArrowUp"]],
  ["Down SS3", "\x1bOB", ["ArrowDown"]],
  ["Right SS3", "\x1bOC", ["ArrowRight"]],
  ["Left SS3", "\x1bOD", ["ArrowLeft"]],
  ["Up Kitty press", "\x1b[1;1:1A", ["ArrowUp"]],
  ["Down Kitty repeat", "\x1b[1;1:2B", ["ArrowDown"]],
  ["Left CSI-u", "\x1b[57350u", ["ArrowLeft"]],
  ["Right CSI-u", "\x1b[57351u", ["ArrowRight"]],
  ["Up CSI-u", "\x1b[57352u", ["ArrowUp"]],
  ["Down CSI-u", "\x1b[57353u", ["ArrowDown"]],
  ["Home CSI", "\x1b[H", ["Home"]],
  ["Home 1~", "\x1b[1~", ["Home"]],
  ["Home 7~", "\x1b[7~", ["Home"]],
  ["Home SS3", "\x1bOH", ["Home"]],
  ["Home Kitty press", "\x1b[1;1:1H", ["Home"]],
  ["Home CSI-u", "\x1b[57356u", ["Home"]],
  ["End CSI", "\x1b[F", ["End"]],
  ["End 4~", "\x1b[4~", ["End"]],
  ["End 8~", "\x1b[8~", ["End"]],
  ["End SS3", "\x1bOF", ["End"]],
  ["End CSI-u", "\x1b[57357u", ["End"]],
  ["PageUp CSI", "\x1b[5~", ["PageUp"]],
  ["PageUp Kitty press", "\x1b[5;1:1~", ["PageUp"]],
  ["PageUp CSI-u", "\x1b[57354u", ["PageUp"]],
  ["PageDown CSI", "\x1b[6~", ["PageDown"]],
  ["PageDown CSI-u", "\x1b[57355u", ["PageDown"]],
  ["Up with Num Lock", "\x1b[1;129A", ["ArrowUp"]],
  ["PageDown keypad", "\x1b[57422u", ["PageDown"]],
]

const PANEL_KEYS: readonly Row[] = [
  ["text", "abc", ["a", "b", "c"]],
  ["a digit", "6", ["6"]],
  ["text CSI-u", "\x1b[97u", ["a"]],
  ["text CSI-u with associated text", "\x1b[97;2;65u", ["A"]],
  ["text xterm", "\x1b[27;1;97~", ["a"]],
  ["slash and dollar", "/$", ["/", "$"]],
  ["slash CSI-u", "\x1b[47u", ["/"]],
  ["Backspace", "\x7f", ["Backspace"]],
  ["Backspace 0x08", "\x08", ["Backspace"]],
  ["Backspace CSI-u", "\x1b[127u", ["Backspace"]],
  ["Backspace xterm", "\x1b[27;1;127~", ["Backspace"]],
  ["Delete", "\x1b[3~", ["Delete"]],
  ["Delete Kitty press", "\x1b[3;1:1~", ["Delete"]],
  ["Delete CSI-u", "\x1b[57349u", ["Delete"]],
  ["Tab", "\t", ["Tab"]],
  ["Tab CSI-u", "\x1b[9u", ["Tab"]],
  ["Enter", "\r", ["Enter"]],
  ["Enter CRLF", "\r\n", ["Enter"]],
  ["Enter LFCR", "\n\r", ["Enter"]],
  ["Enter CSI-u", "\x1b[13u", ["Enter"]],
  ["Enter xterm", "\x1b[27;1;13~", ["Enter"]],
  ...NAV,
]

/** Keys that do nothing at all in the mode `panel`. */
const PANEL_DEAD: readonly (readonly [string, string])[] = [
  ["a bare LF", "\n"],
  ["Shift+Enter CSI-u", "\x1b[13;2u"],
  ["Shift+Enter xterm", "\x1b[27;2;13~"],
  ["Alt+Enter CSI-u", "\x1b[13;3u"],
  ["Alt+Enter xterm", "\x1b[27;3;13~"],
  ["Ctrl+A", "\x01"],
  ["Ctrl+D", "\x04"],
  ["Ctrl+E", "\x05"],
  ["Ctrl+K", "\x0b"],
  ["Ctrl+U", "\x15"],
  ["Ctrl+W", "\x17"],
  ["Ctrl+A CSI-u", "\x1b[97;5u"],
  ["Ctrl+D CSI-u", "\x1b[100;5u"],
  ["Ctrl+E CSI-u", "\x1b[101;5u"],
  ["Ctrl+K CSI-u", "\x1b[107;5u"],
  ["Ctrl+U CSI-u", "\x1b[117;5u"],
  ["Ctrl+W CSI-u", "\x1b[119;5u"],
  ["Ctrl+K xterm", "\x1b[27;5;107~"],
  ["Ctrl+U xterm", "\x1b[27;5;117~"],
  ["Ctrl+W xterm", "\x1b[27;5;119~"],
  ["Ctrl+R", "\x12"],
  ["Ctrl+G", "\x07"],
  ["Ctrl+\\", "\x1c"],
  ["Ctrl+\\ CSI-u", "\x1b[92;5u"],
  ["Ctrl+R CSI-u", "\x1b[114;5u"],
  ["Alt+B", "\x1bb"],
  ["Alt+F", "\x1bf"],
  ["Alt+Left", "\x1b[1;3D"],
  ["Alt+Right", "\x1b[1;3C"],
  ["Alt+Backspace CSI-u", "\x1b[127;3u"],
  ["a key release", "\x1b[97;1:3u"],
  ["an arrow release", "\x1b[1;1:3A"],
]

describe("keys mode panel: the hook only", () => {
  for (const [name, bytes, expected] of PANEL_KEYS) {
    it(`${name} goes to the hook and leaves the buffer`, () => {
      const t = setup({ keys: "panel" })
      const before = t.at()
      t.send(bytes)
      expect(t.hook).toEqual([...expected])
      expect(t.buf.toString()).toBe(DRAFT)
      expect(t.at()).toEqual(before)
      expect(t.queue).toEqual([])
      expect(t.calls).toEqual([])
    })
  }

  for (const [name, bytes] of PANEL_DEAD) {
    it(`${name} does nothing`, () => {
      const t = setup({ keys: "panel" })
      const before = t.at()
      t.send(bytes)
      expect(t.hook).toEqual([])
      expect(t.buf.toString()).toBe(DRAFT)
      expect(t.at()).toEqual(before)
      expect(t.queue).toEqual([])
      expect(t.calls).toEqual([])
    })
  }

  it("a bracketed paste is one Paste key with the clean text, and no paste hook runs", () => {
    const t = setup({ keys: "panel" })
    let chain = 0
    t.pasteHooks.register({
      id: "chip",
      priority: 50,
      onPaste: () => {
        chain++
        return { kind: "insert", text: "[chip]" }
      },
    })
    t.send("\x1b[200~fix\r\nthe \x07bug\x1b[201~")
    expect(t.hook).toEqual(["Paste"])
    expect(t.pasted).toEqual(["fix\nthe bug"])
    expect(chain).toBe(0)
    expect(t.buf.toString()).toBe(DRAFT)
  })

  it("a paste in 2 reads is one Paste key", () => {
    const t = setup({ keys: "panel" })
    t.send("\x1b[200~ab")
    t.send("cd\x1b[201~")
    expect(t.pasted).toEqual(["abcd"])
    expect(t.buf.toString()).toBe(DRAFT)
  })

  it("a paste with no end marker goes to the hook at the idle timeout", () => {
    const t = setup({ keys: "panel" })
    t.send("\x1b[200~abc")
    t.fire(3000)
    expect(t.pasted).toEqual(["abc"])
    expect(t.buf.toString()).toBe(DRAFT)
  })

  it("an empty paste sends no key and reads no clipboard image", () => {
    const t = setup({ keys: "panel" })
    let reads = 0
    t.pasteHooks.register({
      id: "media",
      priority: 90,
      onPaste: () => ({
        kind: "defer",
        run: async () => {
          reads++
          return "[Image #1]"
        },
      }),
    })
    t.send("\x1b[200~\x1b[201~")
    expect(t.hook).toEqual([])
    expect(reads).toBe(0)
  })

  for (const [name, bytes] of [
    ["raw", "\x16"],
    ["CSI-u", "\x1b[118;5u"],
    ["xterm", "\x1b[27;5;118~"],
  ] as const) {
    it(`Ctrl+V ${name} sends the clipboard text as Paste`, () => {
      const t = setup({ keys: "panel", clipboard: "from the clipboard" })
      t.send(bytes)
      expect(t.hook).toEqual(["Paste"])
      expect(t.pasted).toEqual(["from the clipboard"])
      expect(t.buf.toString()).toBe(DRAFT)
    })
  }

  it("Ctrl+V with an empty clipboard sends nothing", () => {
    const t = setup({ keys: "panel" })
    t.send("\x16")
    expect(t.hook).toEqual([])
    expect(t.buf.toString()).toBe(DRAFT)
  })

  it("keeps the order of many keys in one read", () => {
    const t = setup({ keys: "panel" })
    t.send("a\x1b[Bb\x7f\r")
    expect(t.hook).toEqual(["a", "ArrowDown", "b", "Backspace", "Enter"])
  })

  it("keeps a split CSI key and a split SS3 key intact", () => {
    const t = setup({ keys: "panel" })
    for (const part of ["\x1b", "[", "5", "~", "\x1b", "O", "H"]) t.send(part)
    expect(t.hook).toEqual(["PageUp", "Home"])
  })

  it("leaves Shift+Tab, Ctrl+Shift+Tab and Alt+M to their handlers", () => {
    const t = setup({ keys: "panel" })
    t.send("\x1b[Z\x1b[9;2u\x1b[9;6u\x1bm\x1b[109;3u")
    expect(t.calls).toEqual([
      "cycle-forward",
      "cycle-forward",
      "cycle-backward",
      "mode-interrupt",
      "mode-interrupt",
    ])
    expect(t.hook).toEqual([])
  })
})

describe("legacy Alt+Enter, the same bytes as a fast Escape and Enter", () => {
  const pairs = [
    ["ESC CR", "\x1b\r"],
    ["ESC LF", "\x1b\n"],
    ["ESC CR LF", "\x1b\r\n"],
    ["ESC LF CR", "\x1b\n\r"],
  ] as const

  for (const [name, bytes] of pairs) {
    it(`panel: ${name} is one Escape, and the Enter is dropped`, () => {
      const t = setup({ keys: "panel" })
      t.send(bytes)
      expect(t.hook).toEqual(["Escape"])
      expect(t.buf.toString()).toBe(DRAFT)
      expect(t.calls).toEqual([])
      expect(t.fsm).toEqual([])
    })

    it(`panel: ${name} that closes the list does not submit the draft`, () => {
      const t = setup({ keys: "panel", text: "" })
      t.onKey.run = (key) => {
        if (key !== "Escape") return
        t.state.keys = null
        t.state.owned = false
        t.put(DRAFT)
      }
      t.send(bytes)
      expect(t.hook).toEqual(["Escape"])
      expect(t.calls).toEqual([])
      expect(t.buf.toString()).toBe(DRAFT)
    })
  }

  it("panel: ESC and CR in 2 fast reads are the same pair", () => {
    const t = setup({ keys: "panel" })
    t.send("\x1b")
    t.send("\r")
    expect(t.hook).toEqual(["Escape"])
    expect(t.calls).toEqual([])
  })

  it("panel: the keys after the pair still act", () => {
    const t = setup({ keys: "panel" })
    t.send("\x1b\r\x1b[B6")
    expect(t.hook).toEqual(["Escape", "ArrowDown", "6"])
  })

  for (const [name, bytes] of [
    ["ESC CR", "\x1b\r"],
    ["CSI-u", "\x1b[13;3u"],
    ["xterm", "\x1b[27;3;13~"],
  ] as const) {
    it(`editor: ${name} is a new line, and the hook does not get it`, () => {
      const t = setup({ keys: "editor", text: "ab", halt: () => true })
      t.send(bytes)
      expect(t.buf.toString()).toBe("ab\n")
      expect(t.hook).toEqual([])
      expect(t.calls).toEqual([])
    })
  }

  for (const [name, opts] of [
    ["none", { keys: "none" }],
    ["no panel", {}],
  ] as const) {
    it(`${name}: ESC CR goes to the hook as Alt+Enter, then is a new line`, () => {
      const t = setup({ ...opts, text: "ab" })
      t.send("\x1b\r")
      expect(t.hook).toEqual(["Alt+Enter"])
      expect(t.buf.toString()).toBe("ab\n")
    })
  }

  it("a modal of today: ESC CR is Escape, then Enter", () => {
    const t = setup({ owned: true, text: "" })
    t.send("\x1b\r")
    expect(t.hook).toEqual(["Escape", "Enter"])
  })
})

describe("a key that changes the key mode in the middle of a read", () => {
  it("sends the rest of the read to the staged editor", () => {
    const t = setup({ keys: "panel", text: "" })
    t.onKey.run = (key) => {
      if (key === "Enter") t.state.keys = "editor"
    }
    t.send("6\rab\x1b[H")
    expect(t.hook).toEqual(["6", "Enter", "Home"])
    expect(t.buf.toString()).toBe("ab")
  })
})

describe("keys mode editor: the hook first, then the editor", () => {
  for (const [name, bytes, expected] of NAV) {
    it(`${name} reaches the hook, and a halt keeps the cursor`, () => {
      const t = setup({ keys: "editor", halt: () => true })
      t.buf.moveWordLeft()
      const before = t.at()
      t.send(bytes)
      expect(t.hook).toEqual([...expected])
      expect(t.at()).toEqual(before)
      expect(t.queue).toEqual([])
    })
  }

  for (const [name, bytes, to] of [
    ["Left", "\x1b[D", [1, 5]],
    ["Right", "\x1b[C", [1, 7]],
    ["Up", "\x1b[A", [0, 6]],
    ["Home", "\x1b[H", [1, 0]],
    ["Home CSI-u", "\x1b[57356u", [1, 0]],
    ["End", "\x1b[F", [1, 10]],
    ["End SS3", "\x1bOF", [1, 10]],
    ["PageUp", "\x1b[5~", [1, 6]],
  ] as const) {
    it(`${name} moves the cursor when the hook does not halt`, () => {
      const t = setup({ keys: "editor" })
      t.buf.moveWordLeft()
      expect(t.at()).toEqual([1, 6])
      t.send(bytes)
      expect(t.at()).toEqual([...to])
      expect(t.buf.toString()).toBe(DRAFT)
    })
  }

  it("text, slash, Backspace, Delete, Ctrl+W and a newline edit the buffer with no hook", () => {
    const t = setup({ keys: "editor", text: "ab" })
    t.send("c/$\x1b[47u\x1b[100u")
    expect(t.buf.toString()).toBe("abc/$/d")
    t.send("\x7f\x1b[127u")
    expect(t.buf.toString()).toBe("abc/$")
    t.send("\n\x1b[13;2u")
    expect(t.buf.toString()).toBe("abc/$\n\n")
    t.put("one two")
    t.send("\x17")
    expect(t.buf.toString()).toBe("one ")
    expect(t.hook).toEqual([])
    expect(t.queue).toEqual([])
  })

  it("a paste goes into the buffer, through the paste hooks", () => {
    const t = setup({ keys: "editor", text: "" })
    t.pasteHooks.register({
      id: "chip",
      priority: 50,
      onPaste: () => ({ kind: "insert", text: "[chip]" }),
    })
    t.send("\x1b[200~long text\x1b[201~")
    expect(t.buf.toString()).toBe("[chip]")
    expect(t.hook).toEqual([])
  })

  for (const [name, bytes, key] of [
    ["Enter", "\r", "Enter"],
    ["Enter CSI-u", "\x1b[13u", "Enter"],
    ["Tab", "\t", "Tab"],
    ["Tab CSI-u", "\x1b[9u", "Tab"],
  ] as const) {
    it(`${name} goes to the hook first, and a halt stops the editor`, () => {
      const t = setup({ keys: "editor", halt: () => true })
      t.send(bytes)
      expect(t.hook).toEqual([key])
      expect(t.queue).toEqual([])
      expect(t.calls).toEqual([])
      expect(t.buf.toString()).toBe(DRAFT)
    })
  }

  it("no key reaches the queue from an empty staged editor", () => {
    const t = setup({ keys: "editor", text: "" })
    t.send("\x1b[A\x1b[B\x1bOA\x1b[57352u")
    t.send("\r")
    t.send("\x1b[13u")
    t.send("\x7f\x1b[3~")
    t.send("d")
    t.send("\x1b[107u")
    t.send("\x1b[27u")
    expect(t.queue).toEqual([])
    expect(t.buf.toString()).toBe("dk")
  })
})

const ESC = [
  ["raw", "\x1b"],
  ["CSI-u", "\x1b[27u"],
  ["xterm", "\x1b[27;1;27~"],
] as const

describe("Escape", () => {
  for (const keys of ["panel", "editor"] as const) {
    for (const [name, bytes] of ESC) {
      it(`${keys}: ${name} acts at once and never reaches the abort path`, () => {
        // The hook does not halt: the turn must still go on.
        const t = setup({ keys })
        t.send(bytes)
        if (bytes === "\x1b") t.fire(20)
        expect(t.hook).toEqual(["Escape"])
        expect(t.waits(500)).toBe(false)
        expect(t.fsm).toEqual([])
        expect(t.queue).toEqual([])
        expect(t.calls).toEqual([])
      })
    }

    it(`${keys}: 2 raw Escapes are 2 Escape keys`, () => {
      const t = setup({ keys })
      t.send("\x1b\x1b")
      expect(t.hook).toEqual(["Escape", "Escape"])
    })

    it(`${keys}: a raw Escape before a CSI key in one read is an Escape`, () => {
      const t = setup({ keys })
      t.send("\x1b\x1b[B")
      expect(t.hook).toEqual(["Escape", "ArrowDown"])
    })

    it(`${keys}: a fast Enter after the Escape that closes does not submit`, () => {
      const t = setup({ keys })
      t.onKey.run = (key) => {
        if (key !== "Escape") return
        t.state.keys = null
        t.state.owned = false
      }
      t.send("\x1b[27u\r")
      expect(t.hook).toEqual(["Escape"])
      expect(t.calls).toEqual([])
      t.send("\r")
      expect(t.calls).toEqual(["submit"])
    })
  }

  for (const [label, opts] of [
    ["none", { keys: "none" }],
    ["no panel", {}],
  ] as const) {
    it(`${label}: Escape waits 500 ms, calls escapePending one time, then goes on as today`, () => {
      const t = setup(opts)
      t.send("\x1b[27u")
      expect(t.calls).toEqual(["escape-pending"])
      expect(t.waits(500)).toBe(true)
      expect(t.hook).toEqual([])
      t.fire(500)
      expect(t.hook).toEqual(["Escape"])
      expect(t.fsm).toEqual(["esc"])
      expect(t.calls).toEqual(["escape-pending"])
    })

    it(`${label}: 2 Escapes are EscapeEscape`, () => {
      const t = setup({ ...opts, halt: (key) => key === "EscapeEscape" })
      t.send("\x1b\x1b")
      expect(t.hook).toEqual(["EscapeEscape"])
      expect(t.fsm).toEqual([])
    })
  }
})

describe("Ctrl+C", () => {
  for (const keys of ["panel", "editor", "none"] as const) {
    for (const [name, bytes] of [
      ["raw", "\x03"],
      ["CSI-u", "\x1b[99;5u"],
      ["xterm", "\x1b[27;5;99~"],
    ] as const) {
      it(`${keys}: ${name} reaches the abort path, and a fast second one quits`, () => {
        const t = setup({ keys })
        t.send(bytes)
        expect(t.fsm).toEqual(["ctrl-c"])
        expect(t.hook).toEqual([])
        t.send(bytes)
        expect(t.calls).toEqual(["force-quit"])
      })
    }
  }
})

describe("keys mode none: the routes of no overlay", () => {
  const all = [
    ...PANEL_KEYS.map(([name, bytes]) => [name, bytes] as const),
    ...PANEL_DEAD,
    ["a paste", "\x1b[200~x\ny\x1b[201~"] as const,
    ["Ctrl+V", "\x16"] as const,
  ]
  for (const [name, bytes] of all) {
    it(`${name} is the same as with no overlay`, () => {
      const run = (opts: Setup) => {
        const t = setup({ ...opts, clipboard: "clip" })
        t.buf.moveLeft()
        t.send(bytes)
        return [t.buf.toString(), t.at(), t.hook, t.queue, t.fsm, t.calls]
      }
      expect(run({ keys: "none" })).toEqual(run({}))
    })
  }
})

describe("a modal keeps the routes of today", () => {
  it("Home, PageUp, Delete and a paste do not reach the hook", () => {
    const t = setup({ owned: true, text: "" })
    t.send("\x1b[H\x1b[5~\x1b[3~\x1b[200~ab\x1b[201~")
    expect(t.hook).toEqual([])
    expect(t.buf.toString()).toBe("ab")
  })

  it("text, Backspace, arrows and Escape reach the hook", () => {
    const t = setup({ owned: true, text: "" })
    t.send("a\x7f\x1b[A\x1b[27u")
    expect(t.hook).toEqual(["a", "Backspace", "ArrowUp", "Escape"])
    expect(t.calls).toEqual([])
  })
})

describe("an image read that ends while a panel is open", () => {
  function pasteImage(opts: Setup) {
    const t = setup(opts)
    let done: (text: string | null) => void = () => {}
    t.pasteHooks.register({
      id: "media",
      priority: 90,
      onPaste: () => ({
        kind: "defer",
        run: () =>
          new Promise<string | null>((resolve) => {
            done = resolve
          }),
      }),
    })
    t.send("\x1b[200~\x1b[201~")
    return {
      t,
      finish: async (text: string) => {
        done(text)
        for (let i = 0; i < 5; i++) await Promise.resolve()
      },
    }
  }

  for (const keys of ["panel", "editor"] as const) {
    it(`${keys}: the token waits, then goes into the draft after the close`, async () => {
      const { t, finish } = pasteImage({ text: "draft " })
      t.state.keys = keys
      t.state.owned = true
      t.put("")
      await finish("[Image #1]")
      expect(t.buf.toString()).toBe("")
      expect(t.hook).toEqual([])
      t.onKey.run = (key) => {
        if (key !== "Escape") return
        t.state.keys = null
        t.state.owned = false
        t.put("draft ")
      }
      t.send("\x1b[27u")
      expect(t.buf.toString()).toBe("draft [Image #1]")
    })
  }

  it("a token of the staged editor goes into the staged editor", async () => {
    const { t, finish } = pasteImage({ keys: "editor", text: "staged " })
    await finish("[Image #1]")
    expect(t.buf.toString()).toBe("staged [Image #1]")
  })

  it("a token of the staged editor waits while the list is open", async () => {
    const { t, finish } = pasteImage({ keys: "editor", text: "staged " })
    t.state.keys = "panel"
    await finish("[Image #1]")
    expect(t.buf.toString()).toBe("staged ")
    t.state.keys = "editor"
    t.send("\x1b[D")
    expect(t.buf.toString()).toBe("staged [Image #1]")
  })

  it("a stop drops a token that waits", async () => {
    const { t, finish } = pasteImage({ text: "draft " })
    t.state.keys = "panel"
    await finish("[Image #1]")
    t.keys.dispose()
    t.state.keys = null
    t.state.owned = false
    t.send("x")
    expect(t.buf.toString()).toBe("draft x")
  })

  it("with no panel the token goes in at once", async () => {
    const { t, finish } = pasteImage({ text: "draft " })
    await finish("[Image #1]")
    expect(t.buf.toString()).toBe("draft [Image #1]")
  })
})
