import { describe, expect, test } from "bun:test"
import { Hooks } from "@minimal-agent/core/host-kit/hooks"

import { make } from "./editor-controller.fixtures.ts"
import { type EditorHooksEditor, registerEditorPluginHooks } from "./repl-editor-hooks.ts"
import { toCellText } from "./ui/format/text.ts"
import type { PickerView } from "./ui/picker-view.ts"
import type { RewindMarkerData, RewindPanelView } from "./ui/rewind-panel-types.ts"

type Listener = (payload: unknown) => unknown

function makeHarness(editor: EditorHooksEditor = {}) {
  const listeners = new Map<string, Listener>()
  const footerCalls: Array<{ id: string; lines: string[]; priority?: number }> = []
  const cleared: string[] = []
  const prompts: Array<{ prompt: string; continuationPrompt?: string }> = []
  let overlayOwner: string | null = "history-edit"
  const loader = {
    hooks: () => ({
      on: (channel: string, listener: Listener) => listeners.set(channel, listener),
      emitChain: async <T>(_: string, payload: T) => ({ payload }),
    }),
  }
  registerEditorPluginHooks(
    loader,
    {
      isOverlayOwner: (owner) => owner === overlayOwner,
      setPrompt: (prompt, continuationPrompt) => prompts.push({ prompt, continuationPrompt }),
      setFooterLayer: (id, lines, opts) =>
        footerCalls.push({ id, lines, priority: opts?.priority }),
      clearFooterLayer: (id) => cleared.push(id),
      openOverlay: (owner) => {
        overlayOwner = owner
      },
      closeOverlay: (owner) => {
        if (owner === overlayOwner) overlayOwner = null
      },
      ...editor,
    },
    () => ({ prompt: "ASK ❯ ", continuationPrompt: "  " }),
  )
  return {
    emit: (channel: string, payload: unknown) => listeners.get(channel)?.(payload),
    footerCalls,
    cleared,
    prompts,
    setOverlayOwner: (owner: string | null) => {
      overlayOwner = owner
    },
  }
}

const view = {
  title: "Commands",
  rows: [{ id: "a", label: "Ask" }],
  selected: 0,
  actions: [{ key: "Enter", verb: "run" }],
}
const completion = { lines: ["legacy"], source: "slash-menu", completion: view }
const rewind = { owner: "history-edit" }

function structuredHarness() {
  const views: Array<PickerView | null> = []
  const h = makeHarness({
    setPickerView: (next) => views.push(next),
    buffer: () => ({ displayText: (s) => s.replace("ref", "[chip]") }),
  })
  h.setOverlayOwner(null)
  return { ...h, views }
}

describe("structured editor pickers", () => {
  test("delivers completions synchronously and accepts only matching clears", () => {
    const h = structuredHarness()
    h.emit("editor.footer.set", completion)
    expect(h.views).toEqual([view])
    const empty = { ...view, rows: [], empty: "No matches", maxRows: 3 }
    h.emit("editor.footer.set", { ...completion, source: "prompts", completion: empty })
    h.emit("editor.footer.set", { source: "slash-menu", lines: [] })
    h.emit("editor.footer.set", { lines: [] })
    expect(h.views).toEqual([view, empty])
    h.emit("editor.footer.set", { source: "prompts", lines: [] })
    expect(h.views).toEqual([view, empty, null])
    expect(h.footerCalls).toEqual([])
    expect(h.cleared).toEqual([])
  })

  test("modal takeover drops completion and blocks late writes and clears", () => {
    const h = structuredHarness()
    h.emit("editor.footer.set", completion)
    h.emit("editor.overlay.open", rewind)
    h.emit("editor.footer.set", completion)
    h.emit("editor.picker.set", { ...view, owner: "other" })
    h.emit("editor.picker.set", { ...view, ...rewind, footer: "Confirm" })
    h.emit("editor.footer.set", { source: "slash-menu", lines: [] })
    h.emit("editor.footer.set", { lines: [] })
    h.emit("editor.picker.clear", { owner: "other" })
    h.emit("editor.overlay.close", { owner: "other" })
    expect(h.views).toEqual([view, null, { ...view, footer: "Confirm" }])
    h.emit("editor.overlay.close", rewind)
    h.emit("editor.footer.set", completion)
    h.emit("editor.picker.clear", rewind)
    expect(h.views.slice(-2)).toEqual([null, view])
    expect(h.cleared).toEqual([])
  })

  test("preserves row ids and disabled focus but cleans all visible text after chip expansion", () => {
    const h = structuredHarness()
    h.emit("editor.overlay.open", rewind)
    h.emit("editor.picker.set", {
      ...rewind,
      title: "\x1b[31mTitle\x1b[0m",
      rows: [{ id: "ref", label: "ref\ntext", hint: "ref\x07", disabled: true }],
      selected: 0,
      footer: "Warning\r",
      actions: [{ key: "Enter\t", verb: "send\x1b[2J" }],
    })
    h.emit("editor.picker.clear", rewind)
    expect(h.views).toEqual([
      {
        title: "Title",
        rows: [{ id: "ref", label: "[chip] text", hint: "[chip]", disabled: true }],
        selected: 0,
        footer: "Warning",
        actions: [{ key: "Enter", verb: "send" }],
      },
      null,
    ])
  })

  test("invalid payloads cannot replace the current display", () => {
    const h = structuredHarness()
    h.emit("editor.footer.set", completion)
    for (const patch of [
      { selected: -1 },
      { selected: 1 },
      { selected: 0.5 },
      { rows: [null] },
      { rows: [{ id: "a", label: "A", disabled: 1 }] },
      { actions: [{ key: "run" }] },
      { maxRows: 0 },
      { empty: true },
      { footer: 1 },
      { title: null },
    ]) {
      h.emit("editor.footer.set", { ...completion, completion: { ...view, ...patch } })
    }
    h.emit("editor.footer.set", { ...completion, source: "" })
    h.emit("editor.footer.set", { ...completion, lines: [] })
    h.emit("editor.footer.set", { lines: ["legacy"], completion: view })
    expect(h.views).toEqual([view])
    h.emit("editor.overlay.open", rewind)
    h.emit("editor.picker.set", { ...rewind, ...view, actions: [false] })
    expect(h.views).toEqual([view, null])
    expect(h.footerCalls).toEqual([])
  })

  test("only an owned modal can request confirmation", () => {
    const h = structuredHarness()
    const review = { ...view, rows: [{ id: "send", label: "Send", confirm: true }] }
    h.emit("editor.footer.set", { ...completion, completion: review })
    h.emit("editor.overlay.open", rewind)
    h.emit("editor.picker.set", {
      ...view,
      ...rewind,
      rows: [{ id: "send", label: "Send", confirm: 1 }],
    })
    h.emit("editor.picker.set", { ...review, ...rewind })
    expect(h.views).toEqual([review])
  })

  test("restores editing instructions after a completion on older sinks", () => {
    const h = makeHarness()
    h.emit("editor.prompt.set", { ...rewind, prompt: "Edit" })
    h.emit("editor.overlay.close", rewind)
    h.emit("editor.footer.set", { source: rewind.owner, lines: ["Instructions"] })
    h.emit("editor.footer.set", completion)
    h.emit("editor.footer.set", { source: "slash-menu", lines: [] })
    expect(h.footerCalls.map((call) => call.lines)).toEqual([
      ["Instructions"],
      ["legacy"],
      ["Instructions"],
    ])
  })

  test("never restores obsolete lines after a source upgrades to a completion", () => {
    const h = makeHarness()
    h.setOverlayOwner(null)
    h.emit("editor.footer.set", { source: "slash-menu", lines: ["previous"] })
    h.emit("editor.footer.set", completion)
    h.emit("editor.footer.set", { ...completion, source: "prompts" })
    h.emit("editor.footer.set", { source: "prompts", lines: [] })
    expect(h.footerCalls.at(-1)?.lines).toEqual(["legacy"])
    expect(h.cleared).toEqual(["overlay"])
  })

  test("only the prompt owner can suppress completions and release them", () => {
    const calls: boolean[] = []
    const h = makeHarness({ setCompletionSuppressed: (value) => calls.push(value) })
    const prompt = { ...rewind, prompt: "Edit", suppressCompletions: true }
    h.emit("editor.prompt.set", { ...prompt, owner: "other" })
    h.emit("editor.prompt.set", { ...prompt, suppressCompletions: 1 })
    h.emit("editor.prompt.set", prompt)
    h.emit("editor.overlay.close", rewind)
    h.emit("editor.prompt.clear", { owner: "other" })
    h.emit("editor.footer.set", completion)
    expect(calls).toEqual([true])
    expect(h.footerCalls).toEqual([])
    h.emit("editor.prompt.clear", rewind)
    h.emit("editor.footer.set", completion)
    expect(calls).toEqual([true, false])
    expect(h.footerCalls[0]?.lines).toEqual(["legacy"])
  })

  test("scopes editing instructions separately from modal ownership", () => {
    const h = structuredHarness()
    h.emit("editor.overlay.open", rewind)
    h.emit("editor.prompt.set", { ...rewind, prompt: "Edit" })
    h.emit("editor.overlay.close", rewind)
    h.emit("editor.footer.set", { source: rewind.owner, lines: ["Instructions"] })
    h.emit("editor.footer.set", { lines: [] })
    h.emit("editor.footer.set", { source: "prompts", lines: [] })
    expect(h.footerCalls[0]?.lines).toEqual(["Instructions"])
    expect(h.cleared).toEqual([])
    h.emit("editor.prompt.clear", rewind)
    h.emit("editor.footer.set", { source: rewind.owner, lines: [] })
    expect(h.cleared).toEqual(["overlay"])
  })

  test("old sinks receive lines and clear only the active display", () => {
    const lines: string[][] = []
    const h = makeHarness({
      setFooterLayer: undefined,
      clearFooterLayer: undefined,
      setFooterLines: (next) => lines.push(next),
    })
    h.setOverlayOwner(null)
    h.emit("editor.footer.set", completion)
    h.emit("editor.footer.set", { source: "prompts", lines: [] })
    h.emit("editor.overlay.open", rewind)
    expect(lines).toEqual([["legacy"], []])
    h.emit("editor.picker.set", { ...rewind, ...view })
    h.emit("editor.footer.set", { source: "slash-menu", lines: [] })
    expect(lines.at(-1)?.join(" ")).toContain("Ask")
    h.emit("editor.picker.clear", rewind)
    expect(lines.at(-1)).toEqual([])
  })
})

describe("editor.prompt hook protocol", () => {
  test("sets while owned then clears after overlay closes to the fresh base prompt", async () => {
    const h = makeHarness()
    await h.emit("editor.prompt.set", {
      owner: "history-edit",
      prompt: "ASK ↶ REWIND ❯ ",
      continuationPrompt: "  ",
    })
    expect(h.prompts).toEqual([{ prompt: "ASK ↶ REWIND ❯ ", continuationPrompt: "  " }])
    h.setOverlayOwner(null)
    await h.emit("editor.prompt.clear", { owner: "history-edit" })
    expect(h.prompts).toEqual([
      { prompt: "ASK ↶ REWIND ❯ ", continuationPrompt: "  " },
      { prompt: "ASK ❯ ", continuationPrompt: "  " },
    ])
  })

  test("rejects prompt writes from a non-owner", async () => {
    const h = makeHarness()
    h.setOverlayOwner("other")
    await h.emit("editor.prompt.set", { owner: "history-edit", prompt: "REWIND ❯ " })
    expect(h.prompts).toEqual([])
  })
})

describe("editor.picker hook protocol", () => {
  test("renders a host-owned picker frame and clears only its owner", async () => {
    const h = makeHarness()
    await h.emit("editor.picker.set", {
      owner: "history-edit",
      title: "Edit earlier prompt",
      rows: [
        { id: "u2", label: "Second prompt", hint: "newest" },
        { id: "u1", label: "First prompt" },
      ],
      selected: 1,
      footer: "↑↓ select · Enter edit · Esc cancel",
    })
    expect(h.footerCalls).toHaveLength(1)
    expect(h.footerCalls[0]?.lines.join("\n")).toContain("First prompt")
    // Picker's selected-row marker is a violet `▌`, matching the queue overlay
    // and the Picker primitive's rendering contract.
    expect(h.footerCalls[0]?.lines.join("\n")).toContain("▌")

    await h.emit("editor.picker.clear", { owner: "other" })
    expect(h.cleared).toEqual([])
    await h.emit("editor.picker.clear", { owner: "history-edit" })
    expect(h.cleared).toEqual(["overlay"])
  })

  test("rejects frames from a non-owner without painting", async () => {
    const h = makeHarness()
    h.setOverlayOwner("another-overlay")
    await h.emit("editor.picker.set", {
      owner: "history-edit",
      rows: [{ id: "u1", label: "prompt" }],
      selected: 0,
    })
    expect(h.footerCalls).toEqual([])
  })

  test("rejects malformed frames without painting", async () => {
    const h = makeHarness()
    await h.emit("editor.picker.set", {
      owner: "history-edit",
      rows: [{ id: "u1", label: "prompt" }],
      selected: "nope",
    })
    expect(h.footerCalls).toEqual([])
  })
})

describe("rewind panel payloads on the real bus and editor (U-CLI-09)", () => {
  const LIST = { ...rewind, mode: "panel", keys: "panel" }
  const MARKER = { title: "Rewound to before prompt 3", rows: [{ label: "Removed", text: "1" }] }
  const PANEL: RewindPanelView = {
    title: { text: "Rewind", tone: "normal" },
    strip: [],
    keyRow: { pairs: [{ key: "Esc", verb: "close" }] },
  }

  function realHarness() {
    const hooks = new Hooks()
    const markers: Array<RewindMarkerData | null> = []
    const { ctrl, compositor, stdin } = make({ hooks, bareEscapeMs: 0, doubleEscapeMs: 500 })
    registerEditorPluginHooks({ hooks: () => hooks }, ctrl, null, null, {
      onRewindMarker: (data) => markers.push(data),
    })
    ctrl.start()
    const emit = async (channel: string, payload: unknown) => hooks.emitSync(channel, payload)
    const plain = () => (compositor.last()?.lines ?? []).map(toCellText).join("\n")
    return { ctrl, stdin, markers, emit, plain }
  }

  test("mode, keys and draft reach the editor", async () => {
    const h = realHarness()
    h.ctrl.setBuffer("my draft")
    await h.emit("editor.overlay.open", LIST)
    expect(h.ctrl.overlayTakesKeys()).toBe(true)
    expect(h.ctrl.overlayHidesPrompt()).toBe(false)
    expect(h.ctrl.buffer().toString()).toBe("")
    await h.emit("editor.overlay.open", { ...LIST, keys: "editor" })
    expect([h.ctrl.overlayTakesKeys(), h.ctrl.overlayTakesEsc()]).toEqual([false, true])
    await h.emit("editor.buffer.set", { text: "staged" })
    await h.emit("editor.overlay.close", { ...rewind, draft: "keep" })
    expect(h.ctrl.buffer().toString()).toBe("staged")
    await h.emit("editor.overlay.open", { ...LIST, keys: "bad" })
    expect(h.ctrl.overlayTakesKeys()).toBe(true)
    await h.emit("editor.overlay.close", rewind)
    expect(h.ctrl.buffer().toString()).toBe("staged")
    await h.emit("editor.overlay.open", { ...rewind, keys: "editor" })
    expect(h.ctrl.overlayHidesPrompt()).toBe(true)
    h.ctrl.stop()
  })

  test("panel draws its rows, and the marker goes to the host", async () => {
    const h = realHarness()
    await h.emit("editor.picker.set", { ...rewind, panel: PANEL })
    expect(h.plain()).not.toContain("Rewind")
    await h.emit("editor.overlay.open", LIST)
    await h.emit("editor.picker.set", { owner: "other", panel: PANEL })
    await h.emit("editor.picker.set", { ...rewind, panel: { title: 1 } })
    expect(h.markers).toEqual([])
    await h.emit("editor.picker.set", { ...rewind, panel: PANEL })
    expect(h.plain()).toContain("Rewind")
    await h.emit("editor.picker.set", { ...rewind, panel: { ...PANEL, marker: MARKER } })
    expect(h.markers).toEqual([null, MARKER])
    await h.emit("editor.picker.clear", rewind)
    expect(h.plain()).not.toContain("Rewind")
    await h.emit("editor.overlay.close", rewind)
    expect(h.markers).toEqual([null, MARKER, null])
    h.ctrl.stop()
  })

  test("a completion menu paints with the keys none, and not with editor or panel", async () => {
    const h = realHarness()
    await h.emit("editor.overlay.open", { ...LIST, keys: "editor" })
    await h.emit("editor.footer.set", completion)
    expect(h.plain()).not.toContain("Commands")
    await h.emit("editor.overlay.open", { ...LIST, keys: "none" })
    await h.emit("editor.footer.set", completion)
    expect(h.plain()).toContain("Commands")
    await h.emit("editor.overlay.open", LIST)
    expect(h.plain()).not.toContain("Commands")
    h.ctrl.stop()
  })

  test("escHint is kept, and an empty text clears it", async () => {
    const h = realHarness()
    const seen: string[] = []
    h.ctrl.onEscPending((text) => seen.push(text))
    const hint = { owner: "history-edit", source: "history-edit", lines: [] }
    await h.emit("editor.footer.set", { ...hint, escHint: "Esc again to rewind" })
    h.stdin.send("\x1b")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toEqual(["Esc again to rewind"])
    await h.emit("editor.footer.set", { ...hint, escHint: "" })
    h.ctrl.stop()
    h.ctrl.start()
    h.stdin.send("\x1b")
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(seen).toHaveLength(1)
    h.ctrl.stop()
  })
})
