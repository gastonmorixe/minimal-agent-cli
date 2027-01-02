import { describe, expect, test } from "bun:test"
import type { RewindPanelView } from "../ui/rewind-panel-types.ts"
import { readRewindPanel } from "./rewind-panel-payload.ts"

const same = (text: string): string => text
const full: RewindPanelView = {
  title: { text: "Rewind · 6/9", tone: "normal", tail: "edited" },
  rows: [
    {
      kind: "prompt",
      id: "p6",
      number: 6,
      time: "10:15",
      parts: [{ text: "[Image 1]", tone: "chip" }, { text: " look" }],
      tools: 28,
      plus: 0,
      edited: true,
    },
    { kind: "removed", id: "s-backup-01", time: "11:20", text: "removed chat" },
    { kind: "older", count: 2, text: "2 older removed chats" },
    { kind: "other", id: "o", time: "10:05", origin: "timer", text: "check the CI" },
    { kind: "action", id: "edit", label: "Edit and send", hint: "" },
    { kind: "compaction", time: "14:20" },
    { kind: "message", text: "No prompt" },
  ],
  selected: 0,
  strip: [
    {
      label: "Goes away",
      labelTone: "violet",
      parts: [{ text: "4 replies" }, { text: "⚠ up", tone: "gold", keep: true }],
      cut: "parts",
    },
    { parts: [], cut: "ellipsis" },
  ],
  draftRow: "my draft",
  keyRow: { question: "Again?", busy: "● Stopping", pairs: [{ key: "Enter", verb: "edit" }] },
  guardsEnter: true,
  marker: {
    title: "↶ Rewound",
    rows: [{ label: "Removed", text: "prompts 6 to 9" }],
    tail: "/undo brings the chat back",
    note: "The user went back.\nFiles stay.",
  },
}
const least = {
  title: { text: "Rewind", tone: "normal" },
  strip: [],
  keyRow: { pairs: [] },
}

describe("readRewindPanel", () => {
  test("reads a full view and a least view", () => {
    expect(readRewindPanel(full, same)).toEqual(full)
    expect(readRewindPanel(least, same)).toEqual(least as unknown as RewindPanelView)
  })

  test("reads the panel of an editor.picker.set payload", () => {
    expect(readRewindPanel({ owner: "history-edit", panel: full }, same)).toEqual(full)
    expect(readRewindPanel({ owner: "history-edit", panel: null }, same)).toBeNull()
  })

  test("drops unknown fields and fields that are undefined", () => {
    const view = readRewindPanel(
      {
        ...least,
        rows: [{ kind: "compaction", time: "14:20", evil: 1 }],
        draftRow: undefined,
        extra: true,
      },
      same,
    )
    expect(view).toEqual({
      ...least,
      rows: [{ kind: "compaction", time: "14:20" }],
    } as unknown as RewindPanelView)
    expect(view && Object.keys(view)).not.toContain("draftRow")
  })

  test("cleans each text, and never the id", () => {
    const id = "a\x1b[31m  b"
    const view = readRewindPanel(
      {
        ...least,
        rows: [
          {
            kind: "prompt",
            id,
            number: 1,
            time: "10:15",
            parts: [{ text: "[#1]", tone: "chip" }, { text: "  a\x1b[2J\n\u202Eb " }],
          },
        ],
        marker: { title: "t\x07", rows: [], note: "one\x1b[2J\ntwo" },
      },
      (text) => text.replace("[#1]", "[Image 1]"),
    )
    expect(view?.rows).toEqual([
      {
        kind: "prompt",
        id,
        number: 1,
        time: "10:15",
        parts: [{ text: "[Image 1]", tone: "chip" }, { text: " a b " }],
      },
    ])
    expect(view?.marker).toEqual({ title: "t", rows: [], note: "one\ntwo" })
  })

  const prompt = { kind: "prompt", id: "p", number: 1, time: "10:15", parts: [] }
  const strip = { parts: [], cut: "parts" }
  const bad: [name: string, payload: unknown][] = [
    ["undefined", undefined],
    ["null", null],
    ["a text", "panel"],
    ["a list", []],
    ["an empty object", {}],
    ["no title", { ...least, title: undefined }],
    ["a text as title", { ...least, title: "Rewind" }],
    ["a wrong title tone", { ...least, title: { text: "a", tone: "loud" } }],
    ["a wrong title tail", { ...least, title: { text: "a", tone: "warn", tail: 1 } }],
    ["rows that are not a list", { ...least, rows: {} }],
    ["a null row", { ...least, rows: [null] }],
    ["an unknown row kind", { ...least, rows: [{ kind: "other2", text: "a" }] }],
    ["a row kind of the prototype", { ...least, rows: [{ kind: "toString" }] }],
    ["a prompt with no id", { ...least, rows: [{ ...prompt, id: undefined }] }],
    ["a prompt number as text", { ...least, rows: [{ ...prompt, number: "1" }] }],
    ["a prompt number that is NaN", { ...least, rows: [{ ...prompt, number: Number.NaN }] }],
    ["a negative tool count", { ...least, rows: [{ ...prompt, tools: -1 }] }],
    ["a tool count of 1.5", { ...least, rows: [{ ...prompt, tools: 1.5 }] }],
    ["a wrong edited flag", { ...least, rows: [{ ...prompt, edited: "yes" }] }],
    ["a wrong part", { ...least, rows: [{ ...prompt, parts: ["a"] }] }],
    ["a wrong part tone", { ...least, rows: [{ ...prompt, parts: [{ text: "a", tone: "x" }] }] }],
    [
      "a wrong origin",
      { ...least, rows: [{ kind: "other", id: "o", time: "1", origin: "me", text: "" }] },
    ],
    ["an older row with no count", { ...least, rows: [{ kind: "older", text: "2 older" }] }],
    ["an action with no hint", { ...least, rows: [{ kind: "action", id: "a", label: "b" }] }],
    ["a selection below 0", { ...least, rows: [prompt], selected: -1 }],
    ["a selection after the end", { ...least, rows: [prompt], selected: 1 }],
    ["a selection of 0.5", { ...least, rows: [prompt], selected: 0.5 }],
    ["no strip", { ...least, strip: undefined }],
    ["a wrong cut", { ...least, strip: [{ ...strip, cut: "none" }] }],
    ["a wrong label", { ...least, strip: [{ ...strip, label: 1 }] }],
    ["a wrong label tone", { ...least, strip: [{ ...strip, labelTone: "sky" }] }],
    [
      "a wrong strip tone",
      { ...least, strip: [{ ...strip, parts: [{ text: "a", tone: "chip" }] }] },
    ],
    ["a wrong keep", { ...least, strip: [{ ...strip, parts: [{ text: "a", keep: 1 }] }] }],
    ["a wrong draft", { ...least, draftRow: {} }],
    ["no key row", { ...least, keyRow: undefined }],
    ["no pairs", { ...least, keyRow: {} }],
    ["a pair with no verb", { ...least, keyRow: { pairs: [{ key: "Enter" }] } }],
    ["a wrong question", { ...least, keyRow: { pairs: [], question: 1 } }],
    ["a wrong busy text", { ...least, keyRow: { pairs: [], busy: true } }],
    ["a wrong guard", { ...least, guardsEnter: 1 }],
    ["a null marker", { ...least, marker: null }],
    ["a marker with no rows", { ...least, marker: { title: "a" } }],
    ["a wrong marker row", { ...least, marker: { title: "a", rows: [{ label: "b" }] } }],
    ["a wrong marker note", { ...least, marker: { title: "a", rows: [], note: 1 } }],
  ]
  for (const [name, payload] of bad) {
    test(`gives null for ${name}`, () => expect(readRewindPanel(payload, same)).toBeNull())
  }
})
