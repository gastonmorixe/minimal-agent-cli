/**
 * Panel mode of the editor controller (U-CLI-03, controller part): the saved
 * draft, the 3 key modes, the panel rows in the frame, and the key facts.
 */

import { describe, expect, it } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import { PanelMode } from "./editor/panel-mode.ts"
import { make } from "./editor-controller.fixtures.ts"
import type { EditorKeyPayload } from "./editor-controller.ts"
import { EditorBuffer } from "./input/editor-buffer.ts"
import { effectiveDisplayWidth } from "./terminal/nerd-glyph-width.ts"
import { toCellText } from "./ui/format/text.ts"
import { liveAreaRowBudget } from "./ui/live-area-fit.ts"
import type { RewindPanelView } from "./ui/rewind-panel-types.ts"
import { renderRewindPanel } from "./ui/rewind-panel-view.ts"
import { c } from "./ui/style/ansi.ts"

const OWNER = "history-edit"
const DRAFT = "first line\nsecond"
const LIST = { mode: "panel", keys: "panel" } as const
const STAGED = { mode: "panel", keys: "editor" } as const
const WAITING = { mode: "panel", keys: "none" } as const

const view: RewindPanelView = {
  title: { text: "Rewind", tone: "normal" },
  rows: [
    { kind: "prompt", id: "u3", number: 3, time: "11:20", parts: [{ text: "third prompt" }] },
    { kind: "prompt", id: "u2", number: 2, time: "11:10", parts: [{ text: "second prompt" }] },
  ],
  selected: 0,
  strip: [{ label: "Removes", parts: [{ text: "2 replies" }], cut: "parts" }],
  keyRow: {
    pairs: [
      { key: "Enter", verb: "edit" },
      { key: "Esc", verb: "close" },
    ],
  },
}

interface Setup {
  rows?: number
  columns?: number
  resizeDebounceMs?: number
  bareEscapeMs?: number
  doubleEscapeMs?: number
}

function setup(opts: Setup = {}) {
  const hooks = new Hooks()
  const keys: EditorKeyPayload[] = []
  hooks.on<EditorKeyPayload>("editor.key", (payload) => void keys.push({ ...payload }), {
    caller: "plugin",
  })
  const { rows = 24, ...rest } = opts
  const fixture = make({ hooks, ...rest })
  const { ctrl, compositor, output } = fixture
  output.rows = rows
  const submits: string[] = []
  ctrl.on("submit", (text: string) => submits.push(text))
  ctrl.start()
  return {
    ...fixture,
    keys,
    submits,
    names: () => keys.map((payload) => payload.key),
    text: () => ctrl.buffer().toString(),
    at: () => [ctrl.buffer().row, ctrl.buffer().col],
    /** Put the draft in the editor, with the cursor at `row` and `col`. */
    draft: (row: number, col: number) => {
      ctrl.setBuffer(DRAFT)
      ctrl.buffer().row = row
      ctrl.buffer().col = col
    },
    lines: () => compositor.last()?.lines ?? [],
    plain: () => (compositor.last()?.lines ?? []).map(toCellText),
  }
}

describe("no panel", () => {
  it("an open with no options is the modal of today", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay("config")
    expect(t.ctrl.overlayTakesKeys()).toBe(true)
    expect(t.ctrl.overlayTakesEsc()).toBe(true)
    expect(t.ctrl.overlayHidesPrompt()).toBe(true)
    expect(t.lines()).toEqual([])
    expect(t.text()).toBe("")
    t.ctrl.closeOverlay("config")
    expect(t.text()).toBe("")
    expect(t.ctrl.overlayTakesKeys()).toBe(false)
    expect(t.ctrl.overlayTakesEsc()).toBe(false)
    expect(t.ctrl.overlayHidesPrompt()).toBe(false)
    t.ctrl.stop()
  })

  it("a close option and a view do nothing for a modal", () => {
    const t = setup()
    t.ctrl.openOverlay("config")
    t.ctrl.setRewindPanel(view)
    expect(t.lines()).toEqual([])
    t.ctrl.setBuffer("typed")
    t.ctrl.closeOverlay("config", { draft: "keep" })
    expect(t.text()).toBe("")
    t.ctrl.stop()
  })

  it("prependToSavedDraft gives false with no panel and for a modal", () => {
    const t = setup()
    expect(t.ctrl.prependToSavedDraft("stopped")).toBe(false)
    t.ctrl.openOverlay("config")
    expect(t.ctrl.prependToSavedDraft("stopped")).toBe(false)
    t.ctrl.closeOverlay("config")
    expect(t.text()).toBe("")
    t.ctrl.stop()
  })
})

describe("keys panel", () => {
  it("saves the draft with its cursor, empties the buffer and shows the draft dim", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    expect(t.text()).toBe("")
    expect(t.ctrl.overlayTakesKeys()).toBe(true)
    expect(t.ctrl.overlayTakesEsc()).toBe(true)
    expect(t.ctrl.overlayHidesPrompt()).toBe(false)
    expect(t.plain()).toEqual(expect.arrayContaining(["> first line", "  second"]))
    const row = t.lines().find((line) => line.includes("first line")) ?? ""
    expect(row).toContain(`${c.dim("x").split("x")[0]}first line`)
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    expect(t.ctrl.isOverlayOwned()).toBe(false)
    t.ctrl.stop()
  })

  it("draws the panel rows above the editor rows, with the cursor at the end of the title row", () => {
    const t = setup()
    t.draft(1, 2)
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.setRewindPanel(view)
    const panel = renderRewindPanel(view, 80, 24)
    expect(panel.length).toBeGreaterThan(2)
    const first = t.lines().indexOf(panel[0] ?? "")
    expect(first).toBeGreaterThanOrEqual(0)
    expect(t.lines().slice(first, first + panel.length)).toEqual(panel)
    expect(t.plain()[first + panel.length]).toBe("> first line")
    expect(t.compositor.last()?.cursor).toEqual({
      row: first,
      col: effectiveDisplayWidth(toCellText(panel[0] ?? "")),
    })
    t.ctrl.setRewindPanel(null)
    expect(t.lines()).not.toContain(panel[0])
    expect(t.plain()).toContain("> first line")
    t.ctrl.stop()
  })

  it("no key changes the draft, each key goes to the hook, and completions are off", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    t.stdin.send("x")
    t.stdin.send("\x7f")
    t.stdin.send("\r")
    expect(t.names()).toEqual(expect.arrayContaining(["x", "Backspace", "Enter"]))
    expect(t.keys.every((payload) => payload.suppressCompletions === true)).toBe(true)
    expect(t.keys.every((payload) => payload.buffer === "")).toBe(true)
    expect(t.submits).toEqual([])
    expect(t.text()).toBe("")
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    t.stdin.send("\x1b[A")
    expect(t.keys.at(-1)?.suppressCompletions).toBeUndefined()
    t.ctrl.stop()
  })

  it("a paste goes to the hook as the key Paste with its text", async () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    t.stdin.send("\x1b[200~pasted text\x1b[201~")
    await new Promise((resolve) => setTimeout(resolve, 30))
    const paste = t.keys.find((payload) => payload.key === "Paste")
    expect(paste?.text).toBe("pasted text")
    expect(t.text()).toBe("")
    t.ctrl.stop()
  })

  it("prependToSavedDraft puts a text before the saved draft", () => {
    const t = setup()
    t.draft(1, 3)
    t.ctrl.openOverlay(OWNER, LIST)
    expect(t.ctrl.prependToSavedDraft("1. stopped\n2. queued")).toBe(true)
    expect(t.text()).toBe("")
    expect(t.plain()).toEqual(
      expect.arrayContaining(["> 1. stopped", "  2. queued", "  first line", "  second"]),
    )
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(`1. stopped\n2. queued\n${DRAFT}`)
    expect(t.at()).toEqual([3, 3])
    t.ctrl.stop()
  })

  it("prependToSavedDraft with no draft puts the cursor at the end of the text", () => {
    const t = setup()
    t.ctrl.openOverlay(OWNER, LIST)
    expect(t.ctrl.prependToSavedDraft("stopped\nprompt")).toBe(true)
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe("stopped\nprompt")
    expect(t.at()).toEqual([1, 6])
    t.ctrl.stop()
  })
})

describe("keys editor", () => {
  it("a change of keys by the same owner changes only the keys", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.setRewindPanel(view)
    t.ctrl.setBuffer("staged text")
    t.ctrl.setBufferStyleLayer("chips", [{ start: 0, end: 6, style: "\x1b[35m" }])
    t.ctrl.openOverlay(OWNER, STAGED)
    expect(t.text()).toBe("staged text")
    expect(t.lines().join("\n")).toContain("\x1b[35m")
    expect(t.ctrl.isOverlayOwner(OWNER)).toBe(true)
    expect(t.ctrl.overlayTakesKeys()).toBe(false)
    expect(t.ctrl.overlayTakesEsc()).toBe(true)
    expect(t.ctrl.overlayHidesPrompt()).toBe(false)
    // The view stays, and the cursor is in the editor again.
    const panel = renderRewindPanel(view, 80, 24)
    expect(t.lines()).toEqual(expect.arrayContaining(panel))
    const cursor = t.compositor.last()?.cursor
    expect(t.plain()[cursor?.row ?? -1]).toBe("> staged text")
    t.ctrl.stop()
  })

  it("the editor is live, Enter goes to the hook first and never submits", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, STAGED)
    expect(t.text()).toBe("")
    t.stdin.send("new")
    expect(t.text()).toBe("new")
    t.stdin.send("\r")
    expect(t.keys.at(-1)).toMatchObject({ key: "Enter", buffer: "new", suppressCompletions: true })
    expect(t.submits).toEqual([])
    expect(t.ctrl.prependToSavedDraft("stopped")).toBe(true)
    expect(t.text()).toBe("new")
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(`stopped\n${DRAFT}`)
    expect(t.at()).toEqual([1, 4])
    t.ctrl.stop()
  })

  it("a change back to keys panel empties the buffer and shows the draft again", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, STAGED)
    t.ctrl.setBuffer("staged text")
    t.ctrl.openOverlay(OWNER, LIST)
    expect(t.text()).toBe("")
    expect(t.plain()).toContain("> first line")
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    t.ctrl.stop()
  })

  it('a close with draft "keep" leaves the buffer and drops the copy', () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, STAGED)
    t.ctrl.setBuffer("kept text")
    t.ctrl.closeOverlay(OWNER, { draft: "keep" })
    expect(t.text()).toBe("kept text")
    expect(t.ctrl.isOverlayOwned()).toBe(false)
    t.ctrl.openOverlay("config")
    t.ctrl.closeOverlay("config")
    expect(t.text()).toBe("")
    t.ctrl.stop()
  })
})

describe("keys none", () => {
  it("gives the normal Enter and submit, with completions on", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, WAITING)
    t.ctrl.setRewindPanel(view)
    expect(t.ctrl.overlayTakesKeys()).toBe(false)
    expect(t.ctrl.overlayTakesEsc()).toBe(false)
    expect(t.ctrl.overlayHidesPrompt()).toBe(false)
    expect(t.ctrl.prependToSavedDraft("stopped")).toBe(false)
    t.stdin.send("hi")
    t.stdin.send("\r")
    expect(t.keys.at(-1)).toMatchObject({ key: "Enter", buffer: "hi" })
    expect(t.keys.at(-1)?.suppressCompletions).toBeUndefined()
    expect(t.submits).toEqual(["hi"])
    expect(t.lines()).toEqual(expect.arrayContaining(renderRewindPanel(view, 80, 24)))
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    t.ctrl.stop()
  })

  it("a change from none to panel puts the editor text before the saved draft", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, WAITING)
    t.stdin.send("old prompt")
    t.ctrl.openOverlay(OWNER, LIST)
    expect(t.text()).toBe("")
    t.ctrl.closeOverlay(OWNER)
    expect(t.text()).toBe(`old prompt\n${DRAFT}`)
    expect(t.at()).toEqual([1, 4])
    t.ctrl.stop()
  })
})

describe("a modal by another owner", () => {
  it("keeps the saved draft, and its close puts the draft back", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.setRewindPanel(view)
    t.ctrl.openOverlay("config")
    expect(t.ctrl.overlayHidesPrompt()).toBe(true)
    expect(t.ctrl.overlayTakesKeys()).toBe(true)
    expect(t.lines()).toEqual([])
    expect(t.text()).toBe("")
    t.stdin.send("x")
    expect(t.keys.at(-1)?.suppressCompletions).toBeUndefined()
    t.ctrl.closeOverlay(OWNER)
    expect(t.ctrl.isOverlayOwner("config")).toBe(true)
    t.ctrl.closeOverlay("config")
    expect(t.ctrl.isOverlayOwned()).toBe(false)
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    // The view of the replaced panel is gone.
    expect(t.lines()).not.toContain(renderRewindPanel(view, 80, 24)[0])
    t.ctrl.stop()
  })

  it("gets the draft back when it opens before a key press, and not after one", () => {
    const t = setup()
    t.draft(0, 4)
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.closeOverlay(OWNER)
    t.ctrl.openOverlay("config")
    expect(t.text()).toBe("")
    t.ctrl.closeOverlay("config")
    expect(t.text()).toBe(DRAFT)
    expect(t.at()).toEqual([0, 4])
    // One key press with the draft in the editor: the copy is dropped.
    t.stdin.send("!")
    expect(t.text()).toBe("firs!t line\nsecond")
    t.ctrl.openOverlay("config")
    t.ctrl.closeOverlay("config")
    expect(t.text()).toBe("")
    t.ctrl.stop()
  })
})

describe("key facts, hint and resize", () => {
  it("the key payload carries the facts, the panel mark and the terminal size", () => {
    const t = setup()
    t.stdin.send("\x1b[A")
    expect(t.keys.at(-1)).toMatchObject({ key: "ArrowUp", panel: 1, termColumns: 80, termRows: 24 })
    expect(t.keys.at(-1)?.turnRunning).toBeUndefined()
    t.ctrl.setKeyFacts(() => ({ turnRunning: true, compacting: false, queued: 2 }))
    t.stdin.send("\x1b[A")
    expect(t.keys.at(-1)).toMatchObject({
      key: "ArrowUp",
      turnRunning: true,
      compacting: false,
      queued: 2,
      panel: 1,
    })
    t.ctrl.stop()
  })

  it("the Esc hint listener gets the kept text when the double-Esc timer starts", async () => {
    const t = setup({ bareEscapeMs: 0, doubleEscapeMs: 500 })
    const seen: string[] = []
    t.ctrl.onEscPending((text) => seen.push(text))
    t.ctrl.setEscHint("Esc again to rewind")
    t.stdin.send("\x1b")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toEqual(["Esc again to rewind"])
    t.ctrl.stop()
  })

  it("a resize draws the last view for the new size, then sends the key Resize", () => {
    const t = setup()
    t.ctrl.notifyResize()
    expect(t.names()).not.toContain("Resize")
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.setRewindPanel(view)
    t.output.columns = 50
    t.output.rows = 15
    t.ctrl.notifyResize()
    expect(t.lines()).toEqual(expect.arrayContaining(renderRewindPanel(view, 50, 15)))
    expect(t.keys.at(-1)).toMatchObject({ key: "Resize", termColumns: 50, termRows: 15 })
    t.ctrl.stop()
  })

  it("Enter is blocked while a resize is pending, for a view that guards Enter (RW-061)", async () => {
    const t = setup({ resizeDebounceMs: 30 })
    t.ctrl.openOverlay(OWNER, STAGED)
    t.ctrl.setRewindPanel({ ...view, guardsEnter: true })
    t.stdin.send("\r")
    expect(t.names().filter((key) => key === "Enter")).toHaveLength(1)
    t.ctrl.notifyResize()
    t.stdin.send("\r")
    expect(t.names().filter((key) => key === "Enter")).toHaveLength(1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    t.stdin.send("\r")
    expect(t.names().filter((key) => key === "Enter")).toHaveLength(2)
    t.ctrl.stop()
  })
})

describe("a short terminal (RW-132)", () => {
  it("no panel row gives way: the tool tree and the queue rows go first", () => {
    const t = setup({ rows: 15 })
    t.draft(0, 4)
    t.ctrl.setStatus(Array.from({ length: 6 }, (_, i) => `tool ${i}`))
    t.ctrl.setDecorationLines(["queue 1", "queue 2"])
    t.ctrl.setFooterLines(["identity"])
    t.ctrl.openOverlay(OWNER, LIST)
    t.ctrl.setRewindPanel(view)
    const panel = renderRewindPanel(view, 80, 15)
    const lines = t.lines()
    const first = lines.indexOf(panel[0] ?? "")
    expect(lines.slice(first, first + panel.length)).toEqual(panel)
    expect(lines.length).toBeLessThanOrEqual(liveAreaRowBudget(15))
    expect(t.compositor.liveHeight).toBe(lines.length)
    expect(lines.at(-1)).toBe("identity")
    expect(t.plain()).toContain("> first line")
    expect(t.plain().filter((line) => line.startsWith("tool")).length).toBeLessThan(6)
    t.ctrl.stop()
  })
})

describe("PanelMode with a fake render", () => {
  function mode() {
    const buf = new EditorBuffer()
    const suppressed: boolean[] = []
    const calls: string[] = []
    const panel = new PanelMode(buf, (on) => suppressed.push(on), undefined, {
      rows: (_view, columns, rows) => {
        calls.push(`${columns}x${rows}`)
        return ["TITLE", "key row"]
      },
      enterBlocked: (_view, columns) => columns < 40,
    })
    return { buf, panel, suppressed, calls }
  }

  it("gives the rows of the injected render for the full terminal size", () => {
    const t = mode()
    expect(t.panel.frame({ columns: 90, rows: 30 })).toBeNull()
    t.panel.change(true, false, LIST)
    expect(t.panel.frame({ columns: 90, rows: 30 })).toBeNull()
    expect(t.panel.setView(view)).toBe(true)
    expect(t.panel.frame({ columns: 90, rows: 30 })).toMatchObject({
      rows: ["TITLE", "key row"],
      cursorCol: 5,
      terminalRows: 30,
    })
    expect(t.calls).toEqual(["90x30"])
    t.panel.change(true, true, STAGED)
    expect(t.panel.frame({ columns: 90, rows: 30 })?.cursorCol).toBeUndefined()
  })

  it("sets the completion switch only for a panel with keys panel or editor", () => {
    const t = mode()
    t.panel.change(true, false)
    t.panel.change(false, false)
    expect(t.suppressed).toEqual([])
    t.panel.change(true, false, LIST)
    t.panel.change(true, true, STAGED)
    t.panel.change(true, true, WAITING)
    t.panel.change(true, true, STAGED)
    t.panel.change(false, false)
    expect(t.suppressed).toEqual([true, false, true, false])
  })

  it("blocks Enter for a guarded view only", () => {
    const t = mode()
    t.panel.change(true, false, STAGED)
    t.panel.setView(view)
    expect(t.panel.blocksEnter({ columns: 30, rows: 24 }, true)).toBe(false)
    t.panel.setView({ ...view, guardsEnter: true })
    expect(t.panel.blocksEnter({ columns: 30, rows: 24 }, false)).toBe(true)
    expect(t.panel.blocksEnter({ columns: 80, rows: 24 }, false)).toBe(false)
    expect(t.panel.blocksEnter({ columns: 80, rows: 24 }, true)).toBe(true)
  })

  it("the editor keeps its budget under the hard limit, and at least 1 row", () => {
    const t = mode()
    expect(t.panel.editorBudget(6, 22, 12, 2)).toBe(6)
    expect(t.panel.editorBudget(6, 13, 9, 2)).toBe(2)
    expect(t.panel.editorBudget(6, 8, 9, 2)).toBe(1)
    expect(t.panel.editorBudget(6, Number.POSITIVE_INFINITY, 9, 2)).toBe(6)
  })
})
