import { describe, expect, test } from "bun:test"
import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import fixture from "./corpus.fixture.json"
import { layoutShell, rowsContent } from "./index"

const commands = fixture as string[]
const strip = (s: string): string => s.replace(/\s+/g, "")
const WIDTHS = [40, 60, 100, 140]

describe("layoutShell corpus invariants", () => {
  test("the fixture has hard commands", () => {
    expect(commands.length).toBeGreaterThanOrEqual(50)
  })

  for (const w of WIDTHS) {
    test(`lossless and inside the width at ${w}`, () => {
      for (const cmd of commands) {
        const rows = layoutShell(cmd, w, { maxRows: 1e9 })
        expect(rowsContent(rows)).toBe(strip(cmd))
        for (const r of rows) expect(displayWidth(r.text)).toBeLessThanOrEqual(w)
      }
    })
  }

  test("short commands print as the input", () => {
    for (const cmd of ["ls -la", "git status", "cd /a && ls"]) {
      const rows = layoutShell(cmd, 100)
      expect(rows.length).toBe(1)
      expect(rows[0]?.text).toBe(cmd)
    }
  })

  test("never throws on broken input", () => {
    for (const cmd of [
      "",
      "'",
      '"$(',
      "if then fi fi",
      "))) ((",
      "for; do",
      "a |",
      "&& b",
      "cat <<EOF",
      "x\\",
    ]) {
      const rows = layoutShell(cmd, 40)
      expect(rowsContent(rows)).toBe(strip(cmd))
    }
  })

  test("a 128 KB input lays out in under 50 ms", () => {
    const inputs = [
      'for f in *; do echo "$f" | grep -v x && cat <<EOF\nline\nEOF\ndone; '.repeat(1900),
      "x".repeat(128 * 1024),
      `bash -c '${"echo a; ".repeat(16000)}'`,
    ]
    for (const big of inputs) {
      layoutShell(big, 100)
      const t0 = performance.now()
      const rows = layoutShell(big, 100)
      expect(performance.now() - t0).toBeLessThan(50)
      expect(rows.length).toBeLessThanOrEqual(200)
    }
  })
})
