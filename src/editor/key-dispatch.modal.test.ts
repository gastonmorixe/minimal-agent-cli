import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import { make } from "../editor-controller.fixtures.ts"
import type { EditorKeyPayload } from "../editor-controller.ts"

const esc = "\x1b[27u"
const enter = "\x1b[13u"

function review() {
  let now = 1000
  const hooks = new Hooks()
  const { ctrl, stdin } = make({ hooks, bareEscapeMs: 0, doubleEscapeMs: 500, nowFn: () => now })
  const modalKeys: string[] = []
  const submitted: string[] = []
  const queued = ["queued prompt"]
  ctrl.on("submit", (text) => submitted.push(text))
  hooks.on<EditorKeyPayload>(
    "editor.key",
    ({ key, result }) => {
      if (!ctrl.isOverlayOwned()) return
      modalKeys.push(key)
      result.halt = true
      if (key === "Escape") {
        ctrl.closeOverlay("review")
        ctrl.setBuffer("draft")
      }
    },
    { caller: "plugin" },
  )
  ctrl.start()
  ctrl.setBuffer("draft")
  ctrl.openOverlay("review")
  return {
    ctrl,
    stdin,
    modalKeys,
    submitted,
    queued,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe("modal key priority", () => {
  for (const [name, escapeKey, enterKey] of [
    ["raw", "\x1b", "\r"],
    ["Kitty", esc, enter],
    ["xterm", "\x1b[27;1;27~", "\x1b[27;1;13~"],
  ] as const) {
    it(`${name} Escape cancels before Enter can confirm or submit the restored draft`, async () => {
      const { ctrl, stdin, modalKeys, submitted } = review()
      try {
        stdin.send(escapeKey)
        if (escapeKey === "\x1b") await new Promise((resolve) => setTimeout(resolve, 5))
        const closed = !ctrl.isOverlayOwned()
        stdin.send(enterKey)
        expect(modalKeys).toEqual(["Escape"])
        expect(closed).toBe(true)
        expect(submitted).toEqual([])
        expect(ctrl.buffer().toString()).toBe("draft")
        stdin.send(enterKey)
        expect(submitted).toEqual(["draft"])
      } finally {
        ctrl.stop()
      }
    })
  }

  it("handles Escape and Enter in one read, including a raw Escape before CSI", () => {
    for (const bytes of [esc + enter, "\x1b\r\n", `\x1b${enter}`]) {
      const { ctrl, stdin, modalKeys, submitted } = review()
      stdin.send(bytes)
      ctrl.stop()
      expect(modalKeys).toEqual(["Escape"])
      expect(submitted).toEqual([])
      expect(ctrl.buffer().toString()).toBe("draft")
    }
  })

  it("allows normal Enter after an edit, another key or the gesture window", () => {
    for (const key of ["x", "\x1b[120u", "\x1b[D", ""]) {
      const { ctrl, stdin, submitted, advance } = review()
      stdin.send(esc)
      if (key) stdin.send(key)
      else advance(501)
      stdin.send(enter)
      ctrl.stop()
      expect(submitted).toEqual([key === "x" || key.endsWith("u") ? "draftx" : "draft"])
    }
  })

  for (const [name, up, down] of [
    ["CSI", "\x1b[A", "\x1b[B"],
    ["Kitty press", "\x1b[1;1:1A", "\x1b[1;1:1B"],
    ["CSI-u", "\x1b[57352u", "\x1b[57353u"],
  ] as const) {
    it(`${name} arrows reach the modal without taking the queued prompt`, () => {
      const { ctrl, stdin, modalKeys, queued } = review()
      ctrl.setQueueKeyHandler((key, ctx) => {
        if (!ctx.atTop || ctx.buffer || !key.startsWith("Arrow")) return { handled: false }
        return { handled: true, buffer: queued.shift() ?? "" }
      })
      stdin.send(up)
      stdin.send(down)
      stdin.send(esc)
      ctrl.stop()
      expect(queued).toEqual(["queued prompt"])
      expect(modalKeys).toEqual(["ArrowUp", "ArrowDown", "Escape"])
      expect(ctrl.buffer().toString()).toBe("draft")
    })
  }

  it("keeps queue commands out of the modal for raw and Kitty keys", () => {
    const { ctrl, stdin, modalKeys } = review()
    const queueKeys: string[] = []
    ctrl.setQueueKeyHandler((key) => {
      queueKeys.push(key)
      return { handled: true }
    })
    stdin.send(`d\x1b[100u\r${enter}${esc}`)
    ctrl.stop()
    expect(queueKeys).toEqual([])
    expect(modalKeys).toEqual(["d", "d", "Enter", "Enter", "Escape"])
  })

  it("keeps a split CSI key intact", () => {
    const { ctrl, stdin, modalKeys } = review()
    stdin.send("\x1b")
    stdin.send("[A")
    ctrl.stop()
    expect(modalKeys).toEqual(["ArrowUp"])
  })
})
