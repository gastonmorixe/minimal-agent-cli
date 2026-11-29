import { describe, expect, test } from "bun:test"
import { layoutShell, rowsContent } from "./index"

const texts = (cmd: string, w: number): string[] => layoutShell(cmd, w).map((r) => r.text)

describe("layoutShell", () => {
  test("breaks a list and leads rows with && and |", () => {
    expect(texts("cd /srv/app && git status --short | head -20; echo done-with-it", 30)).toEqual([
      "cd /srv/app",
      "  && git status --short",
      "    | head -20;",
      "echo done-with-it",
    ])
  })

  test("indents a for body", () => {
    expect(texts("for f in a b c; do echo $f; wc -l $f; done", 24)).toEqual([
      "for f in a b c; do",
      "  echo $f; wc -l $f;",
      "done",
    ])
  })

  test("indents if arms", () => {
    expect(texts("if [ -f a ]; then echo yes; else echo no; fi", 20)).toEqual([
      "if [ -f a ]; then",
      "  echo yes;",
      "else",
      "  echo no;",
      "fi",
    ])
  })

  test("descends into a bash -c payload with double nesting", () => {
    expect(
      texts(`ssh host1 bash -c "'cd /srv/app; for i in 1 2; do echo \\$i; wait; done'" 2>&1`, 22),
    ).toEqual([
      `ssh host1 bash -c "'`,
      "  cd /srv/app;",
      "  for i in 1 2; do",
      "    echo \\$i; wait;",
      "  done",
      `'" 2>&1`,
    ])
  })

  test("wraps a long simple command with a mark", () => {
    const rows = layoutShell("grep -rn pattern-one src/cli/shell-layout src/ui/tool-transcript", 30)
    expect(rows.map((r) => r.text)).toEqual([
      "grep -rn pattern-one \\",
      "    src/cli/shell-layout \\",
      "    src/ui/tool-transcript",
    ])
    expect(rows[0]?.marks).toEqual([{ start: 20, end: 22 }])
  })

  test("chunks a word wider than the row", () => {
    const rows = layoutShell("x".repeat(25), 10)
    expect(rows.every((r) => r.text.length <= 10)).toBe(true)
    expect(rows[0]?.text.endsWith("↩")).toBe(true)
    expect(rowsContent(rows)).toBe("x".repeat(25))
  })

  test("keeps heredoc lines verbatim", () => {
    expect(texts("cat <<'EOF' > /srv/app/f.txt\n  indented line\nEOF", 100)).toEqual([
      "cat <<'EOF' > /srv/app/f.txt",
      "  indented line",
      "EOF",
    ])
  })

  test("collapses rows over maxRows", () => {
    const rows = layoutShell(Array.from({ length: 10 }, (_, k) => `echo ${k}`).join("\n"), 40, {
      maxRows: 4,
    })
    expect(rows.length).toBe(4)
    expect(rows[3]?.text).toBe("… +7 lines")
  })

  test("marks operators and keywords", () => {
    const rows = layoutShell("a && b", 40)
    expect(rows[0]?.spans).toEqual([{ start: 2, end: 4, kind: "op" }])
  })
})
