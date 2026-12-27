/**
 * M3-4 (T8, live parity): `formatToolPreview` cuts the body at
 * `opts.bodyEnd` (from `ToolViewOutcome.outcome.bodyEnd`) when it is valid.
 * The regex `findAnnotationStart` stays as the fallback. For the same
 * content, both paths give the same terminal rows.
 */

import { describe, expect, it } from "bun:test"
import type { ToolViewOutcome } from "@minimal-agent/core/host-kit/tool-executor-adapter"
import { sidebandFixturePresent, testSideband } from "../../test-utils/sideband-fixture.ts"
import type {
  CodeHighlighter,
  CodeHighlightRequest,
} from "../formatter/mdstream-code-highlighter.ts"
import { formatToolPreview } from "./format.ts"
import { createReplToolView } from "./tool-view.ts"

/** A test that needs the real sideband codec of the plugins checkout. It skips when the checkout is missing. */
const itCodec = it.skipIf(!sidebandFixturePresent())
const describeCodec = describe.skipIf(!sidebandFixturePresent())

const BODY = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join("\n")

const ANNOTATIONS: Record<string, string> = {
  "output-truncated": "\n\n[truncated: 14 of 900 lines shown]",
  "output-streak": "\n\n[note: the same error came 3 times]",
  "output-preview":
    '\n\n<ma::agent::output-preview shown="10" total="14" tool="Bash">the user saw only a part of this output.</ma::agent::output-preview>',
  diagnostics: '\n\n<ma::agent::diagnostics count="1">src/a.ts:1 error</ma::agent::diagnostics>',
  "mode-active": '\n\n<ma::agent::mode-active id="plan" since="1" />',
}

const bashOpts = (bodyEnd?: number) => ({
  tool: "Bash",
  sideband: testSideband,
  ...(bodyEnd === undefined ? {} : { bodyEnd }),
})

describeCodec("Task input errors", () => {
  const opts = { tool: "Task", sideband: testSideband }
  const message = "Task 99 was not found."
  const hint = testSideband.render("tool-input-hint", {
    attrs: { field: "id", reason: "not-found" },
    body: message,
  })

  it("shows the hint text with a live body cut or a trailing annotation cut", () => {
    const content = `${hint}${ANNOTATIONS["mode-active"]}`
    const expected = formatToolPreview(message, true, undefined, opts)
    for (const cut of [{ bodyEnd: hint.length }, { bodyEnd: 0 }, {}]) {
      expect(formatToolPreview(content, true, undefined, { ...opts, ...cut })).toEqual(expected)
    }
  })

  it("does not read past a cut inside a hint or expose nested annotations", () => {
    const cut = formatToolPreview(hint, true, undefined, { ...opts, bodyEnd: 4 }).join("\n")
    expect(cut).not.toContain(message)
    expect(cut).not.toContain(hint.slice(0, 4))
    const nested = hint.replace(message, message + ANNOTATIONS["mode-active"])
    const rendered = formatToolPreview(nested, true, undefined, opts).join("\n")
    expect(rendered).toContain(message)
    expect(rendered).not.toContain("ma::agent")
  })

  it("keeps the message when a stored Task error ends inside the closing tag", () => {
    const partial = hint.slice(0, -10)
    expect(formatToolPreview(partial, true, undefined, opts)).toEqual(
      formatToolPreview(message, true, undefined, opts),
    )
  })

  it("preserves error text around a hint and leaves unrelated text alone", () => {
    const content = `Error: ${hint}\nTry again with <id>.`
    expect(formatToolPreview(content, true, undefined, opts)).toEqual(
      formatToolPreview(`Error: ${message}\nTry again with <id>.`, true, undefined, opts),
    )
    const literal = "Unknown <tool-input-hint> in task title"
    expect(formatToolPreview(literal, true, undefined, opts).join("\n")).toContain(literal)
  })
})

describe("formatToolPreview: bodyEnd parity with the regex cut", () => {
  it("0 annotations: bodyEnd = content.length gives the same rows", () => {
    expect(formatToolPreview(BODY, false, undefined, bashOpts(BODY.length))).toEqual(
      formatToolPreview(BODY, false, undefined, bashOpts()),
    )
  })

  for (const [kind, text] of Object.entries(ANNOTATIONS)) {
    itCodec(`${kind}: bodyEnd gives the same rows as the regex`, () => {
      const content = BODY + text
      const withEnd = formatToolPreview(content, false, undefined, bashOpts(BODY.length))
      expect(withEnd).toEqual(formatToolPreview(content, false, undefined, bashOpts()))
      expect(withEnd.join("\n")).not.toContain("ma::agent")
      expect(withEnd.join("\n")).not.toContain("[truncated:")
    })
  }

  itCodec("all annotations stacked in the fixed order: same rows", () => {
    const content = BODY + Object.values(ANNOTATIONS).join("")
    expect(formatToolPreview(content, false, undefined, bashOpts(BODY.length))).toEqual(
      formatToolPreview(content, false, undefined, bashOpts()),
    )
  })

  itCodec(
    "INTENDED FIX (R3, CLI display only): a body with a log line `\\n\\n[note:` is not cut by bodyEnd",
    () => {
      const body = "start\n\n[note: this is a log line]\nend"
      const content = body + ANNOTATIONS["output-truncated"]
      const regexRows = formatToolPreview(content, false, undefined, bashOpts()).join("\n")
      const endRows = formatToolPreview(content, false, undefined, bashOpts(body.length)).join("\n")
      // The old regex found the earliest prefix and cut inside the body. The
      // sideband codec (step 13) reads only the trailing run, so the fallback
      // now keeps the whole body too: the same rows as the bodyEnd path.
      expect(regexRows).toBe(endRows)
      // The bodyEnd path keeps the whole body.
      expect(endRows).toContain("[note: this is a log line]")
      expect(endRows).toContain("end")
      expect(endRows).not.toContain("[truncated:")
    },
  )

  it("a bad bodyEnd gives the old result and never throws", () => {
    const content = BODY + ANNOTATIONS["output-truncated"]
    const old = formatToolPreview(content, false, undefined, bashOpts())
    const bad = [Number.NaN, -1, content.length + 5, 1.5, "3", Infinity, null] as unknown[]
    for (const value of bad) {
      const opts = { tool: "Bash", sideband: testSideband, bodyEnd: value as number }
      expect(() => formatToolPreview(content, false, undefined, opts)).not.toThrow()
      expect(formatToolPreview(content, false, undefined, opts)).toEqual(old)
    }
  })
})

describeCodec("REPL tool view: outcome.bodyEnd", () => {
  const run = async (content: string, withOutcome: boolean): Promise<string[]> => {
    const rows: string[] = []
    const view = createReplToolView({
      writeTranscript: (line) => rows.push(line),
      presentation: new Map(),
      sideband: testSideband,
    })
    const bodyEnd = content.indexOf("\n\n[truncated:")
    const outcome: ToolViewOutcome = {
      content,
      isError: false,
      aborted: false,
      findings: [],
      ...(withOutcome ? { outcome: { bodyEnd, annotations: [] } } : {}),
    }
    const tool = { type: "tool_use" as const, id: "t1", name: "Bash", input: { command: "x" } }
    await view.onToolEvent({ type: "outcome", tool, outcome })
    return rows
  }

  it("shows the same rows with and without `outcome.outcome`", async () => {
    const content = BODY + ANNOTATIONS["output-truncated"]
    expect(await run(content, true)).toEqual(await run(content, false))
  })
})

describeCodec("REPL tool view: Read highlight with `outcome.bodyEnd`", () => {
  // A Read body is `cat -n` text: `<number>\t<code>`.
  const CODE = [
    "const a = 1",
    "function f(x: number) {",
    "  return x + a",
    "}",
    "export { f }",
    "// end",
  ]
  const READ_BODY = CODE.map((line, i) => `${i + 1}\t${line}`).join("\n")
  const FOOTER = "\n\n[truncated: 6 of 900 lines shown]"

  // Deterministic fake: wraps each code line in one ANSI colour code and
  // records the code text that it received.
  const makeHighlighter = (calls: string[]): CodeHighlighter => ({
    warmup: async () => true,
    async highlight({ code }: CodeHighlightRequest) {
      calls.push(code)
      return code
        .split("\n")
        .map((line) => `\x1b[38;2;10;20;30m${line}\x1b[0m`)
        .join("\n")
    },
    close: async () => {},
  })

  const run = async (content: string, outcomeCut: ToolViewOutcome["outcome"]) => {
    const rows: string[] = []
    const calls: string[] = []
    const view = createReplToolView({
      writeTranscript: (line) => rows.push(line),
      presentation: new Map(),
      sideband: testSideband,
      codeHighlighter: makeHighlighter(calls),
    })
    const outcome: ToolViewOutcome = {
      content,
      isError: false,
      aborted: false,
      findings: [],
      ...(outcomeCut ? { outcome: outcomeCut } : {}),
    }
    const tool = {
      type: "tool_use" as const,
      id: "r1",
      name: "Read",
      input: { file_path: "a.ts" },
    }
    await view.onToolEvent({ type: "outcome", tool, outcome })
    return { rows, calls }
  }

  it("shows the same rows with and without `outcome.outcome`, and highlights the body only", async () => {
    const content = READ_BODY + FOOTER
    const bodyEnd = content.indexOf(FOOTER)
    expect(bodyEnd).toBe(READ_BODY.length)

    const withOutcome = await run(content, {
      bodyEnd,
      annotations: [{ kind: "output-truncated", start: bodyEnd, end: content.length }],
    })
    const without = await run(content, undefined)

    expect(withOutcome.rows).toEqual(without.rows)
    // The highlighter gets the code of the body only, never the footer.
    const expectedCode = CODE.join("\n")
    expect(withOutcome.calls).toEqual([expectedCode])
    expect(without.calls).toEqual([expectedCode])
    // The highlight ran (ANSI is in the rows) and the footer is not shown.
    const text = withOutcome.rows.join("\n")
    expect(text).toContain("\x1b[38;2;10;20;30m")
    expect(text).not.toContain("[truncated:")
  })
})

describeCodec("formatToolPreview: stored content with a tool-result envelope (replay)", () => {
  const PAGE = "# Example Domain\n\nThis domain is for use in examples.\n"
  const footer = () => testSideband.render("raw-output", { attrs: { path: "/s/c.raw" } })
  const wrapped = () =>
    testSideband.render("tool-result", {
      attrs: { tool: "Fetch", source: "https://example.com" },
      body: PAGE,
    })
  const fetchOpts = { tool: "Fetch", cols: 100, sideband: testSideband }
  const rows = (content: string) => formatToolPreview(content, false, undefined, fetchOpts)

  it("a wrapped body with a raw-output footer gives the rows of the plain body", () => {
    const plain = rows(`${PAGE}\n\n${footer()}`)
    expect(rows(`${wrapped()}\n\n${footer()}`)).toEqual(plain)
    expect(plain.join("\n")).toContain("This domain is for use in examples.")
  })

  /** The rows with no unwrap step: a given `bodyEnd` skips it, and the codec cut is the cut. */
  const codecCutRows = (content: string) =>
    formatToolPreview(content, false, undefined, {
      ...fetchOpts,
      bodyEnd: testSideband.trailing(content).bodyEnd,
    })

  it("plain content gives the rows of the codec cut (no unwrap)", () => {
    const content = `${PAGE}\n\n${footer()}`
    expect(rows(content)).toEqual(codecCutRows(content))
  })

  it("an envelope that is not at the start is not unwrapped", () => {
    const content = `intro text\n${wrapped()}`
    expect(rows(content)).toEqual(codecCutRows(content))
    expect(rows(content).join("\n")).not.toContain("This domain is for use in examples.")
  })
})
