/**
 * Inline-script rendering in the Bash transcript header.
 *
 * Regression coverage for the reported bug: a one-line `python -c '…; …; …'`
 * rendered as a single header row cut at the terminal width, losing every
 * statement and everything after the cut. With a known width the shell layout
 * engine now lays the command out, and no character of it is lost.
 */

import { describe, expect, it } from "bun:test"

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import type { ToolUseBlock } from "@minimal-agent/core/sdk/messages"

import { formatToolHeaderRows, formatToolInput, formatToolInputContinuation } from "./format.ts"

function tu(name: string, input: Record<string, unknown>): ToolUseBlock {
  return { type: "tool_use", id: "test", name, input } as ToolUseBlock
}

/** The exact command from the bug report, trimmed to fit a test file. */
const REPORTED =
  `uv run --no-project python -c 'from pathlib import Path; ` +
  `p = Path("/Users/user/.agents/AGENTS.md"); s = p.read_text(); ` +
  `checks = {"accepted tags absent": "[accepted]" not in s}; ` +
  `[print(name) for name in checks]'`

/** The header body and the rows of a command, as one list of texts. */
function painted(cmd: string, cols?: number): string[] {
  const head = formatToolInput(tu("Bash", { command: cmd }), cols).replace(/^\$ /, "")
  return [head, ...formatToolInputContinuation(tu("Bash", { command: cmd }), cols)]
}

/** Non-space text of the rows, with the `↩` chunk marks and the ` \` wrap marks removed. */
function content(rows: string[]): string {
  return rows
    .map((r) => r.replace(/↩$/, "").replace(/ \\$/, ""))
    .join("")
    .replace(/\s+/g, "")
}

describe("formatToolInput — inline script payload (known width)", () => {
  it("keeps every character of the script at a narrow width", () => {
    // The reported symptom: everything past `Path("/Users…` was gone.
    for (const cols of [60, 80, 100]) {
      const rows = painted(REPORTED, cols)
      expect(content(rows)).toBe(REPORTED.replace(/\s+/g, ""))
      expect(rows.join("\n")).not.toContain("...(+")
    }
  })

  it("keeps the closing quote on the last row", () => {
    const rows = painted(REPORTED, 100)
    expect(rows[rows.length - 1]?.endsWith("'")).toBe(true)
  })

  it("keeps every rendered row inside the terminal width", () => {
    for (const cols of [60, 80, 100, 140, 200]) {
      for (const row of formatToolHeaderRows({ tool: tu("Bash", { command: REPORTED }), cols })) {
        expect(displayWidth(row)).toBeLessThanOrEqual(cols)
      }
    }
  })

  it("keeps a script that fits on the header row", () => {
    const cmd = `python -c 'a = 1; b = 2; c = 3' | head -5`
    expect(formatToolInput(tu("Bash", { command: cmd }), 200)).toBe(`$ ${cmd}`)
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }), 200)).toEqual([])
  })

  it("shows a long script in full, with no 30-row cap", () => {
    const stmts = Array.from({ length: 40 }, (_, i) => `x${i} = ${i}`)
    const cmd = `python -c '${stmts.join("; ")}'`
    const rows = painted(cmd, 100)
    expect(content(rows)).toBe(cmd.replace(/\s+/g, ""))
    expect(rows.join("\n")).not.toMatch(/\.\.\.\(\+\d+L\) more/)
  })
})

describe("formatToolInput — inline script payload (unknown width)", () => {
  it("stays a single header row when the width is unknown (non-TTY)", () => {
    // Piped output and most unit tests have no `cols`; they must keep the
    // historical single-line header shape.
    expect(formatToolInput(tu("Bash", { command: `node -e 'a(); b()'` }))).toBe(
      `$ node -e 'a(); b()'`,
    )
    expect(formatToolInputContinuation(tu("Bash", { command: `node -e 'a(); b()'` }))).toEqual([])
  })

  it("keeps the newline path: first line on the header, then PS2 rows", () => {
    const nl = `python -c 'a = 1\nb = 2\nc = 3'`
    expect(formatToolInput(tu("Bash", { command: nl }))).toBe("$ python -c 'a = 1")
    expect(formatToolInputContinuation(tu("Bash", { command: nl }))).toEqual([
      "> b = 2",
      "> c = 3'",
    ])
  })
})

describe("formatToolInput — long commands with a known width", () => {
  it("keeps the tail of a long command visible, with no elision", () => {
    const cmd = `npx esbuild src/index.ts --bundle --minify ${"src/very/deep/module.ts ".repeat(6)}--outfile=dist/bundle.js`
    const rows = painted(cmd, 100)
    expect(rows.join("\n")).toContain("--outfile=dist/bundle.js")
    expect(rows.join("\n")).not.toContain("...(+")
    for (const r of rows) expect(displayWidth(r)).toBeLessThanOrEqual(100)
  })

  it("chunks a single unbreakable token, with no character lost", () => {
    const cmd = `x${"y".repeat(400)}`
    const rows = painted(cmd, 100)
    expect(content(rows)).toBe(cmd)
    expect(rows.join("\n")).not.toContain("...(+")
  })
})
