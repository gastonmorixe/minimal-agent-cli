/**
 * Architecture guard: the plain-text logs do not depend on the TUI. No source
 * file in `src/logging/` imports from `src/ui/`. So a log row can never get
 * box chrome, gutters or screen padding from a TUI helper.
 *
 * Test files are out of scope: a parity test can compare a log row with the
 * TUI draw of the same request.
 */

import { describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const LOGGING_DIR = join(import.meta.dirname, "..", "logging")
const UI_IMPORT = /\bfrom\s+["'](?:\.\.\/)+ui\/|\bimport\(\s*["'](?:\.\.\/)+ui\//

/** Every non-test `.ts` source file under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...sourceFiles(p))
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) out.push(p)
  }
  return out
}

/** The lines of `text` that import from `ui/`. */
function uiImports(text: string): string[] {
  return text.split("\n").filter((line) => UI_IMPORT.test(line))
}

describe("architecture: src/logging does not import src/ui", () => {
  it("scans the request dump files", () => {
    const names = sourceFiles(LOGGING_DIR).map((p) => p.slice(LOGGING_DIR.length + 1))
    expect(names).toContain("request-dump-text.ts")
    expect(names).toContain("request-dump-header.ts")
  })

  it("has no import from ../ui/ in src/logging/**", () => {
    const hits = sourceFiles(LOGGING_DIR).flatMap((p) =>
      uiImports(readFileSync(p, "utf8")).map((line) => `${p}: ${line.trim()}`),
    )
    expect(hits).toEqual([])
  })

  it("the scan finds a planted import", () => {
    const planted =
      'import { x } from "../ui/status/debug-dump.ts"\nconst m = await import("../../ui/a.ts")'
    expect(uiImports(planted)).toHaveLength(2)
  })
})
