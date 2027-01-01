/**
 * The Edit and Write preview of a resumed session against the live preview.
 *
 * Each case runs real tools through the core, records the rows of the live
 * tool view, then loads the session file and replays it. The record holds line
 * numbers only, so the resumed view has no context lines. An old, damaged or
 * too large record must show the change with no line number.
 */

import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSession } from "@minimal-agent/core/host/session-restore"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"
import { replayToScrollback, toolDisplaysFromRecords } from "./session-replay.ts"
import { deriveDisplayFallback } from "./session-replay-derivers.ts"
import {
  fixtureSyntheticTextProviders,
  textFixturesPresent,
} from "./test-utils/text-fixture-providers.ts"
import type { TestSendResult, TestTransport } from "./test-utils/transport-types.ts"
import type { CodeHighlighter } from "./ui/formatter/mdstream-code-highlighter.ts"
import { formatToolPreview } from "./ui/tool-transcript/format.ts"
import { createReplToolView } from "./ui/tool-transcript/tool-view.ts"

const SID = "edit-preview"
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "")
/** The body rows of the tool cards, without color and frame. */
const bodyRows = (text: string): string[] =>
  stripAnsi(text)
    .split("\n")
    .filter((l) => /^ {2}[│╰]/.test(l))
    .map((l) => l.slice(4))
    .filter((l) => l !== "")

type Call = { name?: "Edit" | "Write"; input: Record<string, unknown> }
type Row = Record<string, unknown>

/** Run the calls on a file with `before`. Give the live rows and the session directory. */
async function runLive(before: string, calls: Call[]) {
  const dir = mkdtempSync(join(tmpdir(), "ma-edit-preview-"))
  dirs.push(dir)
  const file = join(dir, "a.ts")
  writeFileSync(file, before)
  const blocks = calls.map(({ name = "Edit", input }, i) => ({
    type: "tool_use" as const,
    id: `call_${i}`,
    name,
    input: { file_path: file, ...input },
  }))
  let round = 0
  const sendFn = async function* (): AsyncGenerator<unknown, TestSendResult> {
    yield ""
    const block = blocks[round++]
    return (
      block === undefined
        ? { blocks: [{ type: "text", text: "done" }], text: "done", stopReason: "end_turn" }
        : { blocks: [block], text: "", stopReason: "tool_use" }
    ) as TestSendResult
  } as unknown as TestTransport
  const live: string[] = []
  const core = await buildTestCore({
    auth: { type: "api-key", token: "test-token" },
    sendFn,
    syntheticTextProviders: fixtureSyntheticTextProviders(),
    store: SessionStore.open({
      sid: SID,
      dir,
      model: "test-model",
      cwd: dir,
      systemHash: "h",
      toolsHash: "h",
      agentVersion: "test",
    }),
    toolView: createReplToolView({
      writeTranscript: (line) => live.push(line),
      presentation: new Map(),
      columns: () => process.stdout.columns,
    }),
  })
  for await (const _ of core.run("go")) {
    // drain
  }
  return { dir, live: bodyRows(live.join("\n")) }
}

/** Resume the session, after an optional change of its tool results on disk. */
async function resume(
  dir: string,
  change?: (row: Row) => void,
  codeHighlighter?: CodeHighlighter,
): Promise<string[]> {
  if (change) {
    const path = join(dir, `${SID}.jsonl`)
    const rows = readFileSync(path, "utf8").trimEnd().split("\n")
    const changed = rows.map((line) => {
      const row = JSON.parse(line) as Row
      if (row.kind === "tool_result") change(row)
      return JSON.stringify(row)
    })
    writeFileSync(path, `${changed.join("\n")}\n`)
  }
  const { messages, records } = loadSession(SID, dir)
  let out = ""
  await replayToScrollback(
    messages,
    { write: (s) => (out += s) },
    {
      toolDisplays: toolDisplaysFromRecords(records),
      toolPresentation: new Map(),
      ...(codeHighlighter ? { codeHighlighter } : {}),
    },
  )
  return bodyRows(out)
}

const TEXT = "one\ntwo\nthree\nfour\nfive\n"
const edit = (old_string: string, new_string: string, replace_all?: boolean): Call => ({
  input: { old_string, new_string, ...(replace_all ? { replace_all } : {}) },
})
const setData = (data: unknown) => (row: Row) => {
  row.outcome = { ...(row.outcome as Row), data }
}

/** The live rows that a resume can show: no context, no gap row, no number padding. */
const changedRows = (live: string[]): string[] =>
  live.filter((r) => /^\s*\d+ [-+]|^\+\d+ −\d+$/.test(r)).map((r) => r.trimStart())

describe.skipIf(!textFixturesPresent())(
  "a resumed Edit shows the changed lines with the numbers of the live preview",
  () => {
    it("(a) edits on lines 2 and 4", async () => {
      const { dir, live } = await runLive(TEXT, [edit("two", "TWO"), edit("four", "FOUR")])
      const rows = ["+1 −1", "2 -two", "2 +TWO", "+1 −1", "4 -four", "4 +FOUR"]
      expect(changedRows(live)).toEqual(rows)
      expect(await resume(dir)).toEqual(rows)
    })

    it("(d) unchanged first and last lines of old_string are not changes", async () => {
      const { dir, live } = await runLive("a\n[b]\ntimeout = 10\nend\n", [
        edit("[b]\ntimeout = 10\nend", "[b]\ntimeout = 25\nend"),
      ])
      expect(live).toEqual([
        "+1 −1",
        "1  a",
        "2  [b]",
        "3 -timeout = 10",
        "3 +timeout = 25",
        "4  end",
      ])
      expect(await resume(dir)).toEqual(["+1 −1", "3 -timeout = 10", "3 +timeout = 25"])
    })

    it("(e) replace_all with two matches on one line, and lines that move", async () => {
      const { dir, live } = await runLive("top\nx x\nmid\nx\n", [edit("x", "y\nz", true)])
      expect(changedRows(live)).toEqual([
        "+5 −2",
        "2 -x x",
        "2 +y",
        "3 +z y",
        "4 +z",
        "4 -x",
        "6 +y",
        "7 +z",
      ])
      // The first two matches are on one line: no hidden line, so no gap row between them.
      const rows = ["2 -x", "2 +y", "3 +z", "2 -x", "3 +y", "4 +z", "⋯", "4 -x", "6 +y", "7 +z"]
      // Each match counts, so the summary agrees with the rows below it.
      expect(await resume(dir)).toEqual(["+6 −3", ...rows])
    })

    it("(e) replace_all with matches that touch, and with matches far apart", async () => {
      for (const [before, from, to] of [
        ["top\nx\nx\nend\n", "x\n", "y\n"],
        ["k\nx\nk\nx\n", "k\nx\n", "k\ny\ny\n"],
        ["x\n1\n2\n3\n4\n5\n6\n7\n8\nx\n", "x", "y\ny"],
      ] as const) {
        const { dir, live } = await runLive(before, [edit(from, to, true)])
        const rows = await resume(dir)
        expect(rows.filter((r) => r.trim() !== "⋯").map((r) => r.trimStart())).toEqual(
          changedRows(live),
        )
      }
    })

    it("keeps CRLF text and text that looks like a patch or the EOF marker", async () => {
      const marker = "\\ No newline at end of file"
      for (const [before, from, to] of [
        ["a\r\nb\r\nc\r\n", "b\r\n", "B\r\nB\r\n"],
        ["a\nb", "b", "b!"],
        [`a\n${marker}\nb\n`, `${marker}\nb`, `b\n${marker}`],
        ["top\n-- a\n++ b\n@@ -9 +9 @@\n", "-- a\n++ b\n@@ -9 +9 @@", "++ b\n@@ -7 +7 @@"],
      ] as const) {
        const { dir, live } = await runLive(before, [edit(from, to)])
        expect(await resume(dir)).toEqual(changedRows(live))
      }
    })

    it("gives each row the number of a line that holds its text, for many small edits", () => {
      const pieces = ["a", "b", "a\n", "b\r\n", "\n", "a\nb", "a\nb\na"]
      const texts = pieces.flatMap((p) => pieces.flatMap((q) => pieces.map((r) => p + q + r)))
      const wrong: string[] = []
      for (const before of texts) {
        for (const from of pieces) {
          const parts = before.split(from)
          if (parts.length === 1) continue
          const lines = parts.slice(1).map(
            (_, i) =>
              parts
                .slice(0, i + 1)
                .join(from)
                .split("\n").length,
          )
          for (const to of ["", ...pieces]) {
            if (from === to) continue
            const now = parts.join(to).split("\n")
            const old = before.split("\n")
            const display = deriveDisplayFallback({
              toolName: "Edit",
              input: { file_path: "a", old_string: from, new_string: to, replace_all: true },
              content: "ok",
              outcome: {
                v: 1,
                bodyEnd: 2,
                annotations: [],
                data: { v: 1, matches: lines.length, lines },
              },
              isError: false,
            })?.display
            const rows = formatToolPreview("ok", false, display, { tool: "Edit" })
              .map((r) => /^ *(\d+) ([-+])([^]*)$/.exec(stripAnsi(r).slice(4)))
              .filter((m) => m !== null)
            const fits = rows.every((m) =>
              (m[2] === "-" ? old : now)[Number(m[1]) - 1]?.includes(m[3]!.replace("␍", "\r")),
            )
            if (!fits || rows.length < lines.length) wrong.push(JSON.stringify([before, from, to]))
          }
        }
      }
      expect(wrong).toEqual([])
    })
  },
)

describe.skipIf(!textFixturesPresent())(
  "a record with no usable line data shows no line number",
  () => {
    const calls = [edit("two\nthree", "two\nTHREE"), edit("four", "FOUR")]
    const unnumbered = ["+1 −1", "-three", "+THREE", "+1 −1", "-four", "+FOUR"]

    it("(b) an old record", async () => {
      const { dir } = await runLive(TEXT, calls)
      expect(await resume(dir, (row) => delete row.outcome)).toEqual(unnumbered)
    })

    it("(c) damaged data", async () => {
      const good = { v: 1, matches: 1, lines: [2] }
      const bad: unknown[] = [
        null,
        7,
        "lines",
        [],
        {},
        { patch: "--- a/a\n+++ b/a\n@@ -2,1 +2,1 @@\n-a\n+b" },
        { ...good, v: 2 },
        { ...good, v: "1" },
        { ...good, matches: 2 },
        { ...good, matches: undefined },
        { ...good, lines: undefined },
        { ...good, lines: 2 },
        { ...good, lines: { 0: 2, length: 1 } },
        { ...good, lines: [] },
        { ...good, lines: [0] },
        { ...good, lines: [-2] },
        { ...good, lines: [2.5] },
        { ...good, lines: ["2"] },
        { ...good, lines: [null] },
        { ...good, lines: [1e10] },
        // One match only, because the call has no replace_all.
        { v: 1, matches: 2, lines: [2, 4] },
      ]
      const { dir } = await runLive(TEXT, calls)
      for (const data of bad) expect(await resume(dir, setData(data))).toEqual(unnumbered)
    })

    it("(c) damaged data of replace_all: order, overlap and limit", async () => {
      const { dir } = await runLive("a\nb\na\nb\n", [edit("a\nb\n", "c\n", true)])
      expect(await resume(dir)).toContain("3 -a")
      const many = Array.from({ length: 101 }, (_, i) => 1 + i * 2)
      for (const lines of [[3, 1], [1, 1], [1, 2], many]) {
        const rows = await resume(dir, setData({ v: 1, matches: lines.length, lines }))
        expect(rows).toEqual(["+1 −2", "-a", "-b", "+c"])
      }
    })

    it("(f) more matches than the limit", async () => {
      const { dir } = await runLive("x\n".repeat(101), [edit("x", "y", true)])
      expect(await resume(dir)).toEqual(["+1 −1", "-x", "+y"])
    })
  },
)

describe.skipIf(!textFixturesPresent())("a resumed Write", () => {
  const write = (content: string): Call => ({ name: "Write", input: { content } })
  const body = ["1  one", "2  two", "3  new"]

  it("shows the counts for a file that had text, and never calls it new", async () => {
    const { dir, live } = await runLive(TEXT, [write("one\ntwo\nnew\n")])
    expect(live[0]).toBe("+1 −3")
    expect(await resume(dir)).toEqual(["file written · +1 −3", ...body])
    const plain: CodeHighlighter = {
      warmup: async () => true,
      highlight: async ({ code }) => code,
      close: async () => {},
    }
    expect((await resume(dir, undefined, plain))[0]).toBe("file written · +1 −3")
  })

  it("shows a new file as the live preview does", async () => {
    const { dir, live } = await runLive("", [write("x\ny\n")])
    expect(live[0]).toBe("new file · 2 lines")
    expect(await resume(dir)).toEqual(live)
  })

  it("shows a neutral label for an old or damaged record", async () => {
    const { dir } = await runLive(TEXT, [write("one\ntwo\nnew\n")])
    const neutral = ["file written · 3 lines", ...body]
    for (const data of [
      undefined,
      null,
      {},
      { patch: "x" },
      { v: 2, newFile: true },
      { v: 1, newFile: "yes" },
      { v: 1, newFile: false },
      { v: 1, added: 1 },
      { v: 1, added: "1", removed: 3 },
      { v: 1, added: -1, removed: 3 },
      { v: 1, added: 1.5, removed: 3 },
      { v: 1, added: 4, removed: 3 },
      { v: 1, added: 0, removed: 0 },
      { v: 1, added: 1, removed: 1e10 },
      { v: 1, added: 1, removed: 3, newFile: true },
    ]) {
      expect(await resume(dir, setData(data))).toEqual(neutral)
    }
    expect(await resume(dir, (row) => delete row.outcome)).toEqual(neutral)
  })
})

describe.skipIf(!textFixturesPresent())(
  "(g) a failed Edit never shows as a completed change",
  () => {
    it("shows the error text, also when the record holds valid line data", async () => {
      const data = { v: 1, matches: 1, lines: [2] }
      const { dir, live } = await runLive(TEXT, [edit("absent", "TWO")])
      expect(live.join("\n")).toContain("Edit error")
      expect(await resume(dir)).toEqual(live)
      expect(await resume(dir, setData(data))).toEqual(live)
      const input = { file_path: "a.ts", old_string: "two", new_string: "TWO" }
      const outcome = { v: 1, bodyEnd: 2, annotations: [], data }
      const base = { toolName: "Edit", input, content: "no", outcome }
      expect(deriveDisplayFallback({ ...base, isError: true })).toBeUndefined()
      expect(deriveDisplayFallback({ ...base, isError: false })).toBeDefined()
    })
  },
)
