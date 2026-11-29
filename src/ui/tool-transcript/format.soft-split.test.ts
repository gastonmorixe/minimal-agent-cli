/**
 * TUI rendering of tool calls: the width-aware Bash header layout.
 *
 * Split out of `format.test.ts` (which exceeded the 810-line lint cap when the
 * non-Bash key:value header tests landed). With a known width, the shell
 * layout engine lays the command out by its structure: the header holds the
 * first row, and the next rows carry the layout indent (no `↳` or `>` sigil).
 * No character is lost, and no row is wider than the body width. With no
 * width, the historical single-line header and `> ` PS2 rows stay.
 */
import { describe, expect, it } from "bun:test"

import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import type { ToolUseBlock } from "@minimal-agent/core/sdk/messages"

import { formatToolHeaderRows, formatToolInput, formatToolInputContinuation } from "./format.ts"

function tu(name: string, input: Record<string, unknown>): ToolUseBlock {
  return { type: "tool_use", id: "test", name, input } as ToolUseBlock
}

/** Cells that a row spends before the body: the 14-cell chrome and the wrap safety cell. */
const CHROME = 15

function rows(cmd: string, cols?: number): string[] {
  const head = formatToolInput(tu("Bash", { command: cmd }), cols).replace(/^\$ /, "")
  return [head, ...formatToolInputContinuation(tu("Bash", { command: cmd }), cols)]
}

/** Non-space text of the rows, with the `↩` chunk marks and the ` \` wrap marks removed. */
function content(rs: string[]): string {
  return rs
    .map((r) => r.replace(/↩$/, "").replace(/ \\$/, ""))
    .join("")
    .replace(/\s+/g, "")
}

function expectLossless(cmd: string, cols: number): string[] {
  const rs = rows(cmd, cols)
  expect(content(rs)).toBe(cmd.replace(/\s+/g, ""))
  for (const r of rs) expect(displayWidth(r)).toBeLessThanOrEqual(cols - CHROME)
  expect(rs.join("\n")).not.toContain("...(+")
  return rs
}

describe("formatToolInput — Bash header (known width)", () => {
  it("keeps a command that fits on the header row", () => {
    expect(formatToolInput(tu("Bash", { command: "ls | wc -l" }), 80)).toBe("$ ls | wc -l")
  })

  it("keeps the historical single-line header when cols is undefined", () => {
    const longCmd = "cd /a && grep -n foo bar | head -10"
    expect(formatToolInput(tu("Bash", { command: longCmd }))).toBe(`$ ${longCmd}`)
  })

  it("keeps the first chain item on the header when the command overflows", () => {
    const cmd = "cd /Users/dev/Projects/mdstream && grep -n -i pat file.md | head -10"
    expect(formatToolInput(tu("Bash", { command: cmd }), 60)).toBe(
      "$ cd /Users/dev/Projects/mdstream",
    )
    expectLossless(cmd, 60)
  })

  it("chunks a command with no operators, with no character lost", () => {
    const cmd = "very-long-single-token-with-no-operators-at-all-x".repeat(3)
    const rs = expectLossless(cmd, 60)
    expect(rs.length).toBeGreaterThan(1)
    expect(rs[0]?.endsWith("↩")).toBe(true)
  })

  it("keeps the whole first line of a heredoc when it fits", () => {
    const cmd = "cat <<EOF && echo done && echo more && echo extra\nfoo\nEOF"
    expectLossless(cmd, 60)
    expect(rows(cmd, 60).join("\n")).toContain("echo extra")
  })
})

describe("formatToolInputContinuation — Bash structure rows (known width)", () => {
  it("returns [] for a command that fits", () => {
    expect(formatToolInputContinuation(tu("Bash", { command: "ls | wc -l" }), 80)).toEqual([])
  })

  it("returns [] when cols is undefined", () => {
    expect(formatToolInputContinuation(tu("Bash", { command: "a && b | c" }))).toEqual([])
  })

  it("puts an overflowing chain item on an indented row that starts with its operator", () => {
    const cmd = "cd /Users/dev/Projects/mdstream && grep -n foo bar.md | head -10"
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }), 60)).toEqual([
      "  && grep -n foo bar.md | head -10",
    ])
  })

  it("renders the user's real-world example in full at cols 107", () => {
    const cmd =
      'cd /Users/dev/Projects/mdstream && grep -n -i "single mega-cell\\|mega.cell\\|mega cell" tmp/markdown-tables-mock-002.md | head -10'
    const rs = expectLossless(cmd, 107)
    expect(rs[0]).toBe("cd /Users/dev/Projects/mdstream")
    expect(rs.join("\n")).toContain("| head -10")
  })

  it("keeps heredoc body lines verbatim at column 0", () => {
    const cmd = 'cat > /tmp/x.txt << "EOF" && echo done\nfoo\nbar\nEOF'
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }), 60)).toEqual([
      "foo",
      "bar",
      "EOF",
    ])
  })

  it("does not split a quote-protected operator", () => {
    const cmd = 'echo "a && b && c && d && e && f && g"'
    const rs = expectLossless(cmd, 40)
    expect(rs.some((r) => r.trimStart().startsWith("&&"))).toBe(false)
  })

  it("does not break at a pipe inside $(...)", () => {
    const cmd = "echo $(date | tr A-Z a-z) && ls /tmp/some/long/path/here"
    expect(formatToolInput(tu("Bash", { command: cmd }), 60)).toBe("$ echo $(date | tr A-Z a-z)")
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }), 60)).toEqual([
      "  && ls /tmp/some/long/path/here",
    ])
  })

  it("shows a long pipeline in full, with no 16-row cap", () => {
    const cmd = Array.from({ length: 18 }, (_, i) => `cmd${i}`).join(" | ")
    const rs = expectLossless(cmd, 40)
    expect(rs.join("\n")).toContain("cmd17")
    expect(rs.join("\n")).not.toMatch(/more$/)
  })

  it("keeps a very long segment in full, inside the width", () => {
    const cmd = `cd /tmp && echo ${"abc ".repeat(200).trimEnd()}`
    expectLossless(cmd, 40)
  })
})

describe("formatToolInputContinuation — multi-line commands (known width)", () => {
  it("lays out a chain, then keeps the verbatim tail of an inline script", () => {
    const cmd = "ls | head && echo more && echo even-more-stuff && python3 -c 'a=1\nprint(a)'"
    const cont = formatToolInputContinuation(tu("Bash", { command: cmd }), 60)
    expect(cont).toContain("  && echo more")
    expect(cont[cont.length - 1]).toBe("print(a)'")
  })

  it("indents a loop body", () => {
    const cmd = "for i in 1 2; do\n  echo $i\ndone"
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }), 80)).toEqual([
      "  echo $i",
      "done",
    ])
  })

  it("shows a long chain and its tail lines in full", () => {
    const longFirst = Array.from({ length: 20 }, (_, i) => `cmd${i}`).join(" && ")
    const cmd = `${longFirst}\ntail1\ntail2\ntail3`
    const rs = rows(cmd, 40)
    expect(rs.join("\n")).toContain("cmd19")
    expect(rs.join("\n")).toContain("tail3")
    expect(rs.join("\n")).not.toContain("...(+")
  })
})

describe("formatToolHeaderRows — the user's real ssh case at cols 120", () => {
  const GPU_SWEEP =
    `ssh host1 bash -c "'cd ~/Projects/app && for g in idle \\"\\" \\"--gpu\\"; do echo \\"== \\$g\\"; ` +
    `( for i in \\$(seq 1 60); do ioreg -r -c AGXAccelerator -d 1 | grep -o \\"Device Utilization %=[0-9]*\\" ` +
    `| cut -d= -f2; sleep 0.1; done | awk \\"{s+=\\\\\\$1} END{print s/NR}\\" ) & wait; done'" 2>&1 ` +
    `| grep -v -e fnm -e "^\\s*\\^" -e sourcing`
  const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "")

  it("shows the full command, inside the width, with the loop end visible", () => {
    const painted = formatToolHeaderRows({
      tool: tu("Bash", { command: GPU_SWEEP }),
      presentation: { icon: "»" },
      timeText: "14:41:11",
      cols: 120,
    }).map(stripAnsi)
    const text = painted.join("\n")
    expect(text).not.toContain("...(+")
    expect(text).toContain("wait;")
    expect(text).toMatch(/^\s+│\s+done$/m)
    expect(text).toContain("sourcing")
    for (const row of painted) expect(displayWidth(row)).toBeLessThanOrEqual(120)
  })
})

describe("formatToolInputContinuation — unknown width keeps PS2 rows", () => {
  it("emits `> ` rows for the tail lines", () => {
    const cmd = 'cat > /tmp/x.txt << "EOF"\nfoo\nbar\nEOF'
    expect(formatToolInputContinuation(tu("Bash", { command: cmd }))).toEqual([
      "> foo",
      "> bar",
      "> EOF",
    ])
  })

  it("caps the tail rows at 16 with a `> ...(+NL) more` row", () => {
    const cmd = `a && b\n${Array.from({ length: 20 }, (_, i) => `tail${i}`).join("\n")}`
    const cont = formatToolInputContinuation(tu("Bash", { command: cmd }))
    expect(cont.length).toBe(17)
    expect(cont[cont.length - 1]).toMatch(/^> \.\.\.\(\+\d+L\) more$/)
  })
})
