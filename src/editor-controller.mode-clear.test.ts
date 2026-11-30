import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"
import { HOLD_GUARD_MS } from "./editor/key-dispatch.ts"
import { make } from "./editor-controller.fixtures.ts"
import type { EditorKeyPayload } from "./editor-controller.ts"
import type { ChipSpan } from "./paste/chip-registry.ts"

function setup(opts: Parameters<typeof make>[0] = {}) {
  let t = 10_000
  const ctx = make({ nowFn: () => t, ...opts })
  let calls = 0
  ctx.ctrl.setModeClearHandler(() => calls++)
  ctx.ctrl.start()
  return {
    ...ctx,
    calls: () => calls,
    tick: (ms: number) => {
      t += ms
    },
  }
}

describe("EditorController: Backspace/Delete on an empty buffer clears the mode", () => {
  for (const [name, seq] of [
    ["byte \\x7f", "\x7f"],
    ["Delete \\x1b[3~", "\x1b[3~"],
    ["kitty \\x1b[127u", "\x1b[127u"],
  ] as const) {
    it(`${name} fires once`, () => {
      const s = setup()
      s.stdin.send(seq)
      expect(s.calls()).toBe(1)
      s.ctrl.stop()
    })
    it(`${name} does not fire while an overlay owns input`, () => {
      const s = setup()
      s.ctrl.openOverlay("x")
      s.stdin.send(seq)
      expect(s.calls()).toBe(0)
      s.ctrl.stop()
    })
  }

  it("kitty repeat/release and Alt+Backspace do not fire", () => {
    const s = setup()
    s.stdin.send("\x1b[127;1:2u")
    s.stdin.send("\x1b[127;1:3u")
    s.stdin.send("\x1b[127;3u")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("Ctrl+D / Ctrl+W / Ctrl+U on empty do not fire", () => {
    const s = setup()
    s.stdin.send("\x04")
    s.stdin.send("\x17")
    s.stdin.send("\x15")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("deleting text (also the last char) does not fire", () => {
    const s = setup()
    s.stdin.send("a")
    s.tick(1000)
    s.stdin.send("\x7f")
    expect(s.ctrl.buffer().toString()).toBe("")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("Backspace at col 0 of a non-empty buffer and a blank multi-line buffer do not fire", () => {
    const s = setup()
    s.stdin.send("ab")
    s.stdin.send("\x01")
    s.tick(1000)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.ctrl.setBuffer("\n")
    s.ctrl.buffer().row = 0
    s.ctrl.buffer().col = 0
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("hold guard: one chunk, separate chunks in the window, then a fresh press after", () => {
    const s = setup()
    s.stdin.send("ab")
    s.stdin.send("\x7f\x7f\x7f")
    expect(s.calls()).toBe(0)
    s.stdin.send("ab")
    s.stdin.send("\x7f")
    s.tick(50)
    s.stdin.send("\x7f")
    s.tick(50)
    s.stdin.send("\x7f")
    s.tick(50)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.tick(HOLD_GUARD_MS)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })

  it("an editor.key listener that halts Backspace (ask-user modal) blocks the clear", () => {
    const hooks = new Hooks()
    const seen: string[] = []
    hooks.on<EditorKeyPayload>(
      "editor.key",
      (p) => {
        seen.push(p.key)
        p.result.halt = true
      },
      { caller: "plugin" },
    )
    const s = setup({ hooks })
    s.stdin.send("\x7f")
    s.stdin.send("\x1b[3~")
    expect(seen).toEqual(["Backspace", "Delete"])
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("an open queue-nav overlay that claims the key blocks the clear", () => {
    const s = setup()
    s.ctrl.setQueueKeyHandler(() => ({ handled: true }))
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("no handler wired is silent; detach with null stops firing", () => {
    const s = setup()
    s.ctrl.setModeClearHandler(null)
    expect(() => s.stdin.send("\x7f")).not.toThrow()
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })
})

/** Each `{...}` of a line is one chip span with the label `[c]`. */
function braces(line: string): ChipSpan[] {
  const out: ChipSpan[] = []
  let open = -1
  Array.from(line).forEach((ch, i) => {
    if (ch === "{") open = i
    if (ch === "}" && open >= 0) {
      out.push({ start: open, end: i + 1, label: "[c]" })
      open = -1
    }
  })
  return out
}

describe("EditorController mode clear: chips, the armed quit modal, editor.key observers", () => {
  it("a chip-only buffer: the press that deletes the chip and a press in the guard do not fire", () => {
    const s = setup({ spanSource: braces })
    s.ctrl.setBuffer("{wxyz}")
    expect(s.ctrl.buffer().isBlank()).toBe(false)
    s.stdin.send("\x7f")
    expect(s.ctrl.buffer().toString()).toBe("")
    expect(s.calls()).toBe(0)
    s.tick(HOLD_GUARD_MS - 1)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.tick(HOLD_GUARD_MS)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })

  it("Backspace that dismisses the armed quit modal does not fire, a later press fires once", () => {
    const s = setup({ armedTickMs: 0 })
    s.stdin.send("\x03")
    expect(s.ctrl.fsmStateForTest().kind).toBe("armed")
    s.stdin.send("\x7f")
    expect(s.ctrl.fsmStateForTest().kind).toBe("idle")
    expect(s.calls()).toBe(0)
    s.tick(HOLD_GUARD_MS)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })

  it("a non-halting editor.key listener sees Backspace on empty and the clear fires, a delete is not dispatched", () => {
    const hooks = new Hooks()
    const seen: string[] = []
    hooks.on<EditorKeyPayload>("editor.key", (p) => seen.push(p.key), { caller: "plugin" })
    const s = setup({ hooks })
    s.stdin.send("\x7f")
    expect(seen.filter((k) => k === "Backspace")).toEqual(["Backspace"])
    expect(s.calls()).toBe(1)
    s.stdin.send("ab")
    s.tick(HOLD_GUARD_MS)
    s.stdin.send("\x7f")
    expect(s.ctrl.buffer().toString()).toBe("a")
    expect(seen.filter((k) => k === "Backspace")).toEqual(["Backspace"])
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })
})

describe("EditorController mode clear: review follow-ups", () => {
  it("two Backspaces in one chunk while armed: the first dismisses, the second does not clear", () => {
    const s = setup({ armedTickMs: 0 })
    s.stdin.send("\x03")
    expect(s.ctrl.fsmStateForTest().kind).toBe("armed")
    s.stdin.send("\x7f\x7f")
    expect(s.ctrl.fsmStateForTest().kind).toBe("idle")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("a fast second Backspace after the armed-dismiss press does not clear", () => {
    const s = setup({ armedTickMs: 0 })
    s.stdin.send("\x03")
    s.stdin.send("\x7f")
    s.tick(50)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("kitty \\x1b[127u that dismisses the armed modal does not clear", () => {
    const s = setup({ armedTickMs: 0 })
    s.stdin.send("\x03")
    s.stdin.send("\x1b[127u")
    expect(s.ctrl.fsmStateForTest().kind).toBe("idle")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("held Backspace on a 1-char buffer: the first auto-repeat after the macOS delay does not clear", () => {
    const s = setup()
    s.stdin.send("a")
    s.tick(1000)
    s.stdin.send("\x7f")
    expect(s.ctrl.buffer().toString()).toBe("")
    s.tick(400)
    s.stdin.send("\x7f")
    s.tick(30)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(0)
    s.tick(HOLD_GUARD_MS)
    s.stdin.send("\x7f")
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })

  it("forward Delete at the end of a non-empty buffer does not clear", () => {
    const s = setup()
    s.stdin.send("ab")
    s.tick(1000)
    s.stdin.send("\x1b[3~")
    expect(s.ctrl.buffer().toString()).toBe("ab")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })

  it("a wired but closed queue-nav handler lets the clear fire", () => {
    const s = setup()
    const keys: string[] = []
    s.ctrl.setQueueKeyHandler((key) => {
      keys.push(key)
      return { handled: false }
    })
    s.stdin.send("\x7f")
    expect(keys).toContain("Backspace")
    expect(s.calls()).toBe(1)
    s.ctrl.stop()
  })

  it("a queue-nav handler that claims the key and sets a buffer gets a repaint", () => {
    const s = setup()
    s.ctrl.setQueueKeyHandler(() => ({ handled: true, buffer: "restored" }))
    s.stdin.send("\x7f")
    expect(s.ctrl.buffer().toString()).toBe("restored")
    expect(s.compositor.last()?.lines.join("\n")).toContain("restored")
    expect(s.calls()).toBe(0)
    s.ctrl.stop()
  })
})
