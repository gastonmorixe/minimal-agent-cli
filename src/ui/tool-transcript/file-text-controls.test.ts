/**
 * Control characters of file text must never reach the terminal as controls.
 *
 * Each case runs real tools through the core, then checks the rows of the live
 * view and of the resumed view, with no highlighter and with one that gives the
 * code back as it got it.
 */

import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadSession } from "@minimal-agent/core/host/session-restore"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { buildTestCore } from "@minimal-agent/core/testing/test-core"
import { replayToScrollback, toolDisplaysFromRecords } from "../../session-replay.ts"
import { renderUnifiedDiff } from "../../terminal-kit/unified-diff.ts"
import {
  fixtureSyntheticTextProviders,
  textFixturesPresent,
} from "../../test-utils/text-fixture-providers.ts"
import type { TestSendResult, TestTransport } from "../../test-utils/transport-types.ts"
import type { CodeHighlighter } from "../formatter/mdstream-code-highlighter.ts"
import { highlightUnifiedDiff } from "./code-highlight-render.ts"
import { renderFindingsPanel } from "./diagnostics-panel.ts"
import { formatToolPreview } from "./format.ts"
import { createReplToolView } from "./tool-view.ts"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Hidden text (a color sequence, which `stripAnsi` removes). */
const HIDDEN = "\x1b[8;35m"
/** Clear screen, window title, C1 CSI, bell, backspace, a CR inside the line, DEL, bidi override. */
const EVIL = `a\x1b[2Jb\x1b]0;T\x07c\x9b31md\x08e\rf\x7fg\u202eh\u2066i${HIDDEN}j`
const SHOWN = "a␛[2Jb␛]0;T␇c<U+009B>31md␈e␍f␡g<U+202E>h<U+2066>i␛[8;35mj"
/** Everything that is not text, after our own colors are gone. */
const UNSAFE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/

const echo: CodeHighlighter = {
  warmup: async () => true,
  highlight: async ({ code }) =>
    code
      .split("\n")
      .map((l) => `\x1b[38;2;1;2;3m${l}\x1b[0m`)
      .join("\n"),
  close: async () => {},
}

type Call = { name: string; input: Record<string, unknown> }

/** The rows of the calls: live, then after a resume. */
async function views(before: string, calls: Call[], codeHighlighter: CodeHighlighter | null) {
  const dir = mkdtempSync(join(tmpdir(), "ma-controls-"))
  dirs.push(dir)
  const file = join(dir, "a.ts")
  writeFileSync(file, before)
  const blocks = calls.map(({ name, input }, i) => ({
    type: "tool_use" as const,
    id: `c${i}`,
    name,
    input: name === "Grep" ? { path: file, ...input } : { file_path: file, ...input },
  }))
  let turn = 0
  const sendFn = async function* (): AsyncGenerator<unknown, TestSendResult> {
    yield ""
    const block = blocks[turn++]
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
      sid: "controls",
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
      codeHighlighter,
      columns: () => 200,
    }),
  })
  for await (const _ of core.run("go")) {
    // drain
  }
  const { messages, records } = loadSession("controls", dir)
  let resumed = ""
  await replayToScrollback(
    messages,
    { write: (s) => (resumed += s) },
    {
      toolDisplays: toolDisplaysFromRecords(records),
      toolPresentation: new Map(),
      ...(codeHighlighter ? { codeHighlighter } : {}),
    },
  )
  return { live: live.join("\n"), resumed }
}

const plainRows = (rows: string): string[] => stripAnsi(rows).split("\n")

describe.skipIf(!textFixturesPresent())("control characters of file text", () => {
  const cases: [string, string, Call[]][] = [
    ["Read", `${EVIL}\n`, [{ name: "Read", input: {} }]],
    ["Grep", `${EVIL}\n`, [{ name: "Grep", input: { pattern: "a", output_mode: "content" } }]],
    ["Write of a new file", "", [{ name: "Write", input: { content: `${EVIL}\n` } }]],
    ["Write of a file with text", "x\n", [{ name: "Write", input: { content: `${EVIL}\n` } }]],
    [
      "Edit, in the added row",
      "x\n",
      [{ name: "Edit", input: { old_string: "x", new_string: EVIL } }],
    ],
    [
      "Edit, in the removed row",
      `${EVIL}\n`,
      [{ name: "Edit", input: { old_string: EVIL, new_string: "x" } }],
    ],
  ]
  for (const [title, before, calls] of cases) {
    for (const highlighter of [null, echo]) {
      it(`${title}: visible, ${highlighter ? "with" : "without"} a highlighter`, async () => {
        const { live, resumed } = await views(before, calls, highlighter)
        for (const out of [live, resumed]) {
          // The raw output: `stripAnsi` would hide this one from the check below.
          expect(out).not.toContain(HIDDEN)
          expect(plainRows(out).filter((row) => UNSAFE.test(row))).toEqual([])
          expect(stripAnsi(out)).toContain(SHOWN)
        }
      })
    }
  }

  it("Edit, in a context row", async () => {
    const call = { name: "Edit", input: { old_string: "x", new_string: "y" } }
    const { live } = await views(`${EVIL}\nx\n`, [call], null)
    expect(live).not.toContain(HIDDEN)
    expect(plainRows(live).filter((row) => UNSAFE.test(row))).toEqual([])
    expect(stripAnsi(live)).toContain(`1  ${SHOWN}`)
  })

  it("keeps the colors of the renderer and of the highlighter", async () => {
    const patch = "@@ -1,1 +1,1 @@\n-a\n+b\x1b[31m"
    expect(renderUnifiedDiff(patch)).toContain("+b␛[31m\x1b[0m")
    expect(await highlightUnifiedDiff(patch, "ts", echo)).toContain("\x1b[38;2;1;2;3mb␛[31m")
  })

  it("wraps on the width of the visible form", () => {
    const display = renderUnifiedDiff(`@@ -1,0 +1,1 @@\n+${"\x1b\u202ex".repeat(40)}`)
    const rows = formatToolPreview("m", false, display, { tool: "Edit", cols: 40 })
    expect(rows.length).toBe(5)
    for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(39)
  })

  it("a stored display of an old session keeps its colors and loses its controls", () => {
    const old = "\x1b[1m@@ -1,1 +1,1 @@\x1b[0m\n\x1b[31m-a\x1b[2J\x07\r\x1b[0m\n+b"
    const rows = formatToolPreview("m", false, old, { tool: "Edit" })
    expect(rows[0]).toEndWith("\x1b[31m-a␛[2J␇\x1b[0m")
  })

  it("a stored footer of an old session keeps its colors and loses its controls", () => {
    const footer = "\x1b[2mshown\x1b[2J\x07 10/12 L\x1b[22m"
    const rows = formatToolPreview("m", false, "@@ -1,1 +1,1 @@\n-a\n+b", { tool: "Edit", footer })
    expect(rows.at(-1)).toEndWith("\x1b[2mshown␛[2J␇ 10/12 L\x1b[22m")
  })

  it("a title shows them too", async () => {
    const patch = "@@ -1,1 +1,1 @@\n-a\n+b"
    const titles = [
      renderUnifiedDiff(patch, EVIL),
      (await highlightUnifiedDiff(patch, "ts", echo, EVIL)) ?? "",
    ].map((out) => out.split("\n")[0] ?? "")
    for (const title of titles) {
      expect(title).not.toContain(HIDDEN)
      expect(stripAnsi(title)).toBe(SHOWN)
    }
  })

  it("a diagnostics panel shows them too", () => {
    for (const text of [{ message: `bad:\n-${EVIL}` }, { message: "bad", code: EVIL }]) {
      const out = renderFindingsPanel([{ severity: "error", source: "t", ...text }]).join("\n")
      expect(out).not.toContain(HIDDEN)
      expect(plainRows(out).filter((row) => UNSAFE.test(row))).toEqual([])
      // The panel makes a CR in a message a line break.
      expect(stripAnsi(out)).toContain("code" in text ? SHOWN : "f␡g<U+202E>h<U+2066>i␛[8;35mj")
    }
  })
})

describe.skipIf(!textFixturesPresent())("CRLF files", () => {
  const CR_FILE = "one\r\ntwo\r\nthree\r\n"
  it("show no mark for the CR at the line end", async () => {
    const calls = [
      { name: "Read", input: {} },
      { name: "Edit", input: { old_string: "two\r\n", new_string: "2\r\n" } },
      { name: "Write", input: { content: "one\r\n2\r\n3\r\n" } },
    ]
    for (const highlighter of [null, echo]) {
      const { live, resumed } = await views(CR_FILE, calls, highlighter)
      for (const out of [live, resumed]) expect(out).not.toMatch(/\r|␍/)
    }
  })

  it("show the CR when it is the only change of a line", () => {
    const rows = stripAnsi(renderUnifiedDiff("@@ -1,2 +1,2 @@\n a\r\n-b\r\n+b")).split("\n")
    expect(rows.slice(1)).toEqual([" a", "-b␍", "+b"])
  })
})
