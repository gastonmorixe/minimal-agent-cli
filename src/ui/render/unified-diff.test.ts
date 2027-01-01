/**
 * Byte-parity pin for the host UI unified-diff renderer.
 *
 * The expected strings below were captured VERBATIM from the historical
 * diff-view plugin renderer on 2026-06-10. They are the characterization
 * contract: the shared plugin-api renderer must produce byte-identical output
 * for the same inputs, so Edit/Write transcript hunks and replay derivations
 * keep the exact pink/lime/cyan styling users saw before the seam landed.
 *
 * NOTE: this test deliberately does NOT import the plugin (that would
 * add a new I2 core→plugins site). Regenerate the pinned bytes only on a
 * deliberate, reviewed styling change.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"

import { renderUnifiedDiff } from "../../terminal-kit/unified-diff.ts"

const PATCH = [
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -1,4 +1,4 @@",
  " const a = 1",
  "-const b = 2",
  "+const b = 3",
  " const c = 4",
  "",
  "plain trailing line",
].join("\n")

/** Plugin output for `renderUnifiedDiff(PATCH)` with no palette env. */
const EXPECTED_PLAIN =
  "\u001b[1m--- a/src/example.ts\u001b[0m\n" +
  "\u001b[1m+++ b/src/example.ts\u001b[0m\n" +
  "\u001b[36m@@ -1,4 +1,4 @@\u001b[0m\n" +
  " const a = 1\n" +
  "\u001b[38;5;199m-const b = 2\u001b[0m\n" +
  "\u001b[38;5;118m+const b = 3\u001b[0m\n" +
  " const c = 4\n" +
  "\n" +
  "plain trailing line"

/** Plugin output for `renderUnifiedDiff(PATCH, "New file: /tmp/target.txt")`. */
const EXPECTED_TITLED =
  "\u001b[1mNew file: /tmp/target.txt\u001b[0m\n" +
  "\u001b[2m─────────────────────────────\u001b[0m\n" +
  EXPECTED_PLAIN

/** A title long enough to hit the 64-cell underline cap. */
const LONG_TITLE = "A very long title that should exceed the sixty-four char underline cap for sure"

/** Plugin output for the long-title underline cap (64 dashes exactly). */
const EXPECTED_LONG_TITLE = `\u001b[1m${LONG_TITLE}\u001b[0m\n\u001b[2m${"─".repeat(64)}\u001b[0m\n${EXPECTED_PLAIN}`

/** Plugin output with MINIMAL_AGENT_PALETTE overriding all three tokens. */
const EXPECTED_PALETTED =
  "\u001b[1m--- a/src/example.ts\u001b[0m\n" +
  "\u001b[1m+++ b/src/example.ts\u001b[0m\n" +
  "\u001b[35m@@ -1,4 +1,4 @@\u001b[0m\n" +
  " const a = 1\n" +
  "\u001b[31m-const b = 2\u001b[0m\n" +
  "\u001b[32m+const b = 3\u001b[0m\n" +
  " const c = 4\n" +
  "\n" +
  "plain trailing line"

describe("ui/render/unified-diff — byte parity with the diff-view plugin renderer", () => {
  let savedPalette: string | undefined

  beforeEach(() => {
    savedPalette = process.env.MINIMAL_AGENT_PALETTE
    delete process.env.MINIMAL_AGENT_PALETTE
  })

  afterEach(() => {
    if (savedPalette === undefined) delete process.env.MINIMAL_AGENT_PALETTE
    else process.env.MINIMAL_AGENT_PALETTE = savedPalette
  })

  it("renders a bare patch byte-identically to the plugin (default palette)", () => {
    expect(renderUnifiedDiff(PATCH)).toBe(EXPECTED_PLAIN)
  })

  it("renders a titled patch byte-identically (title + dim underline)", () => {
    expect(renderUnifiedDiff(PATCH, "New file: /tmp/target.txt")).toBe(EXPECTED_TITLED)
  })

  it("caps the title underline at 64 cells, byte-identically", () => {
    expect(renderUnifiedDiff(PATCH, LONG_TITLE)).toBe(EXPECTED_LONG_TITLE)
  })

  it("honors MINIMAL_AGENT_PALETTE tokens byte-identically", () => {
    process.env.MINIMAL_AGENT_PALETTE = JSON.stringify({
      removal: "\u001b[31m",
      addition: "\u001b[32m",
      "accent-soft": "\u001b[35m",
    })
    expect(renderUnifiedDiff(PATCH)).toBe(EXPECTED_PALETTED)
  })

  it("colors a changed line that looks like a file header as a change", () => {
    const rows = renderUnifiedDiff(
      "--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- text\n---\n+++ more\n+++",
    )
    expect(rows.split("\n").slice(3)).toEqual([
      "\u001b[38;5;199m--- text\u001b[0m",
      "\u001b[38;5;199m---\u001b[0m",
      "\u001b[38;5;118m+++ more\u001b[0m",
      "\u001b[38;5;118m+++\u001b[0m",
    ])
  })

  it("colors such a line as a change also at the end of a hunk, before the next hunk", () => {
    const patch = "@@ -1,2 +1,2 @@\n x\n--- text\n+++ more\n@@ -9 +9 @@\n-c\n+d"
    expect(renderUnifiedDiff(patch).split("\n").slice(2, 4)).toEqual([
      "\u001b[38;5;199m--- text\u001b[0m",
      "\u001b[38;5;118m+++ more\u001b[0m",
    ])
  })

  it("still finds the headers of a second file in one patch", () => {
    const one = "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b"
    const rows = renderUnifiedDiff(`${one}\ndiff --git a/y b/y\n${one}`).split("\n")
    expect(rows[6]).toBe("\u001b[1m--- a/x\u001b[0m")
    expect(rows[7]).toBe("\u001b[1m+++ b/x\u001b[0m")
    // Also with no `diff` row between the files.
    expect(renderUnifiedDiff(`${one}\n${one}`).split("\n")[5]).toBe("\u001b[1m--- a/x\u001b[0m")
  })

  it("finds the headers of a second file when the counts of the first hunk are too large", () => {
    const bold = (row: string) => `\u001b[1m${row}\u001b[0m`
    const next = "--- a/y\n+++ b/y\n@@ -1 +1 @@\n-c\n+d"
    // `diff --git` ends the hunk, also when one row of each side is missing.
    const git = renderUnifiedDiff(`@@ -1,2 +1,2 @@\n-a\n+b\ndiff --git a/y b/y\n${next}`)
    expect(git.split("\n").slice(4, 6)).toEqual([bold("--- a/y"), bold("+++ b/y")])
    // With no `diff` row, the two headers directly before a hunk are enough.
    for (const counts of ["-1,5 +1,5", "-1,3 +1,2", "-1,1 +1,4"]) {
      const rows = renderUnifiedDiff(`@@ ${counts} @@\n-a\n+b\n${next}`).split("\n")
      expect(rows.slice(3, 5)).toEqual([bold("--- a/y"), bold("+++ b/y")])
    }
  })

  it("falls back to defaults on malformed palette JSON", () => {
    process.env.MINIMAL_AGENT_PALETTE = "{not json"
    expect(renderUnifiedDiff(PATCH)).toBe(EXPECTED_PLAIN)
  })
})
