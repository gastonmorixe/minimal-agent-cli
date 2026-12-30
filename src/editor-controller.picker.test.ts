import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"
import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { make } from "./editor-controller.fixtures.ts"
import {
  FOOTER_LAYER_ARMED,
  FOOTER_LAYER_OVERLAY,
  FOOTER_PRIORITY_ARMED,
  FOOTER_PRIORITY_OVERLAY,
} from "./editor-controller.ts"
import { liveAreaRowBudget } from "./ui/live-area-fit.ts"
import type { PickerView } from "./ui/picker-view.ts"

const picker: PickerView = {
  title: "Choose",
  rows: Array.from({ length: 24 }, (_, i) => ({
    id: String(i),
    label: `item${i} with a long description`,
  })),
  selected: 20,
  actions: [{ key: "Enter", verb: "accept" }],
}

function setup(rows: number) {
  const fixture = make({ columns: 42 })
  const { output, ctrl, compositor } = fixture
  output.rows = rows
  ctrl.start()
  ctrl.setFooterLines(["warning", "identity"])
  const frame = () => {
    const { lines, cursor } = compositor.last()!
    expect(lines.length).toBeLessThanOrEqual(liveAreaRowBudget(output.rows))
    expect(compositor.liveHeight).toBe(lines.length)
    expect(lines.every((line) => displayWidth(line) <= output.columns)).toBe(true)
    return { text: lines.join("\n"), cursorLine: lines[cursor!.row], lines }
  }
  return { ...fixture, frame }
}

describe("editor picker", () => {
  it("reflows the same completion on resize and keeps the cursor and identity", () => {
    const { ctrl, frame, output } = setup(15)
    try {
      ctrl.setBuffer("draft")
      ctrl.setPickerView(picker)
      expect(frame().text).toContain("description")
      output.columns = 16
      output.rows = 5
      ctrl.notifyResize()
      expect(frame().cursorLine).toContain("draft")
      expect(frame().text).toContain("item20")
      expect(frame().lines.at(-1)).toBe("identity")
      output.rows = 4
      ctrl.notifyResize()
      expect(frame().text).toContain("item20")
      expect(frame().cursorLine).toContain("draft")
      output.columns = 60
      output.rows = 15
      ctrl.notifyResize()
      expect(frame().text).toContain("description")
      ctrl.setPickerView(null)
      expect(ctrl.buffer().toString()).toBe("draft")
      expect(frame().text).toContain("warning")
      expect(frame().text).not.toContain("item20")
    } finally {
      ctrl.stop()
    }
  })

  it("keeps a wrapped draft's physical cursor row above the selected completion", () => {
    const { ctrl, frame } = setup(6)
    try {
      const draft = `${"x".repeat(400)}end`
      ctrl.setBuffer(draft)
      ctrl.setStatus(Array(10).fill("tool"))
      ctrl.setDecorationLines(["queue"])
      ctrl.setPickerView(picker)
      expect(frame().cursorLine).toContain("end")
      expect(frame().text).toContain("item20")
      expect(frame().lines.at(-1)).toBe("identity")
      ctrl.setFooterLines(["new identity"])
      expect(frame().lines.at(-1)).toBe("new identity")
      ctrl.setPickerView(null)
      expect(ctrl.buffer().toString()).toBe(draft)
    } finally {
      ctrl.stop()
    }
  })

  it("keeps modal focus and help above the compositor cut and drops stale owners", () => {
    const { ctrl, frame, output, compositor } = setup(4)
    try {
      ctrl.setStatus(["tool", "child"])
      ctrl.setDecorationLines(["queue"])
      ctrl.openOverlay("rewind")
      ctrl.setPickerView(picker)
      ctrl.closeOverlay("other")
      expect(frame().text).toContain("item20")
      expect(frame().text).toContain("Enter")
      output.rows = 3
      ctrl.notifyResize()
      expect(frame().text).toContain("item20")
      ctrl.setFooterLayer(FOOTER_LAYER_ARMED, ["quit"], { priority: FOOTER_PRIORITY_ARMED })
      const paints = compositor.liveAreaCalls.length
      ctrl.setPickerView({ ...picker, selected: 15 })
      expect(compositor.liveAreaCalls).toHaveLength(paints)
      expect(frame().lines).toEqual(["quit"])
      ctrl.clearFooterLayer(FOOTER_LAYER_ARMED)
      expect(frame().text).toContain("item15")
      output.rows = 20
      ctrl.openOverlay("other")
      expect(frame().text).not.toContain("item15")
      ctrl.setPickerView(picker)
      ctrl.closeOverlay("other")
      expect(frame().text).not.toContain("item20")
      expect(frame().text).toContain("identity")
    } finally {
      ctrl.stop()
    }
  })

  it("does not disarm an immediate slash with a stale empty startup event", async () => {
    const hooks = new Hooks()
    const edits: string[] = []
    hooks.on<{ text: string }>("editor.buffer.changed", ({ text }) => void edits.push(text), {
      caller: "plugin",
    })
    const { ctrl, stdin } = make({ hooks })
    ctrl.start()
    try {
      stdin.send("/")
      await Bun.sleep(0)
      expect(edits).toEqual(["/"])
      stdin.send("\x7f")
      await Bun.sleep(0)
      expect(edits).toEqual(["/", ""])
    } finally {
      ctrl.stop()
    }
    const restored = make({ hooks }).ctrl
    restored.setBuffer("/restored")
    restored.start()
    try {
      await Bun.sleep(0)
      expect(edits).toEqual(["/", "", "/restored"])
    } finally {
      restored.stop()
    }
  })

  it("marks only the owned prompt's edits and keys for completion suppression", async () => {
    const hooks = new Hooks()
    const keys: (true | undefined)[] = []
    const edits: (true | undefined)[] = []
    for (const [name, seen] of [
      ["editor.key", keys],
      ["editor.buffer.changed", edits],
    ] as const) {
      hooks.on<{ suppressCompletions?: true }>(
        name,
        (payload) => void seen.push(payload.suppressCompletions),
        { caller: "plugin" },
      )
    }
    const { ctrl, stdin } = make({ hooks })
    ctrl.start()
    try {
      ctrl.setCompletionSuppressed(true)
      ctrl.setBuffer("/draft")
      stdin.send("\x1b[A")
      ctrl.setCompletionSuppressed(false)
      ctrl.setBuffer("/normal")
      stdin.send("\x1b[A")
      await Bun.sleep(0)
      expect(keys).toEqual([true, undefined])
      expect(edits).toEqual([true, undefined])
    } finally {
      ctrl.stop()
    }
  })

  it("blocks Enter until the selected action and warning are visible", () => {
    const hooks = new Hooks()
    const keys: string[] = []
    hooks.on<{ key: string }>("editor.key", ({ key }) => void keys.push(key), { caller: "plugin" })
    const { ctrl, output, stdin, compositor } = make({ hooks, columns: 16 })
    const warning = "Drops later chat and queue. Files stay."
    ctrl.start()
    try {
      ctrl.openOverlay("review")
      ctrl.setPickerView({
        ...picker,
        rows: [
          { id: "back", label: "Back" },
          { id: "send", label: "Rewind and send", confirm: true },
        ],
        selected: 1,
        footer: warning,
      })
      expect(compositor.last()!.lines.join(" ")).toContain("Resize")
      stdin.send("\r")
      stdin.send("\x1b[A")
      expect(keys).toEqual(["ArrowUp"])
      output.columns = 65
      output.rows = 3
      ctrl.notifyResize()
      stdin.send("\r")
      expect(keys).toEqual(["ArrowUp"])
      output.rows = 6
      ctrl.notifyResize()
      expect(compositor.last()!.lines.join(" ")).toContain(warning)
      stdin.send("\r")
      expect(keys).toEqual(["ArrowUp", "Enter"])
    } finally {
      ctrl.stop()
    }
  })

  it("keeps inline edit actions ahead of spacing, tools and secondary guidance", () => {
    const { ctrl, frame, output } = setup(6)
    const actions = "Enter review"
    output.columns = 22
    try {
      ctrl.setCompletionSuppressed(true)
      ctrl.setPrompt("↶ REWIND ❯ ")
      ctrl.setBuffer("replacement")
      ctrl.setFooterLayer(FOOTER_LAYER_OVERLAY, [actions, "Esc cancel", "Send replaces prompt"], {
        priority: FOOTER_PRIORITY_OVERLAY,
      })
      expect(frame().text).toContain("replacement")
      expect(frame().text).toContain("Enter review")
      expect(frame().text).toContain("Esc cancel")
      ctrl.setStatus(["busy", "tool", "child"])
      output.rows = 5
      ctrl.notifyResize()
      expect(frame().text).toContain("replacement")
      expect(frame().text).toContain("Enter review")
      expect(frame().text).toContain("Esc cancel")
      output.rows = 4
      ctrl.notifyResize()
      expect(frame().text).toContain("Enter review")
      output.columns = 72
      output.rows = 16
      ctrl.notifyResize()
      expect(frame().lines.slice(-3)).toEqual([actions, "Esc cancel", "Send replaces prompt"])
    } finally {
      ctrl.stop()
    }
  })

  it("restores legacy layers and coalesces updates without a buffer change", () => {
    const { ctrl, frame, compositor } = setup(16)
    try {
      ctrl.setFooterLayer(FOOTER_LAYER_OVERLAY, ["legacy"], { priority: FOOTER_PRIORITY_OVERLAY })
      const paints = compositor.liveAreaCalls.length
      ctrl.batch(() => {
        ctrl.setPickerView(picker)
        ctrl.setPickerView({ ...picker, selected: 12 })
      })
      expect(compositor.liveAreaCalls).toHaveLength(paints + 1)
      expect(frame().text).toContain("item12")
      ctrl.setPickerView(null)
      ctrl.setPickerView(null)
      expect(compositor.liveAreaCalls).toHaveLength(paints + 2)
      expect(frame().text).toContain("legacy")
      ctrl.clearFooterLayer(FOOTER_LAYER_OVERLAY)
      expect(frame().text).toContain("identity")
    } finally {
      ctrl.stop()
    }
  })
})
