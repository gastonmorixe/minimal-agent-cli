import { describe, expect, test } from "bun:test"

import { ambiguousSessionPrefixText, sessionTargetFailureText } from "./session-prefix-text.ts"

describe("ambiguousSessionPrefixText", () => {
  test("names the prefix, the count and each sid, and marks a backup", () => {
    const text = ambiguousSessionPrefixText("0a1b2c3d", [
      { sid: "0a1b2c3d-1111-4222-8333-444455556666" },
      { sid: "0a1b2c3d-1111-4222-8333-444455556666-backup-01", backup: true },
    ])
    expect(text).toBe(
      'session id prefix "0a1b2c3d" is ambiguous: 2 sessions match: ' +
        "0a1b2c3d-1111-4222-8333-444455556666, " +
        "0a1b2c3d-1111-4222-8333-444455556666-backup-01 (backup). " +
        "Use a longer prefix or the full id.",
    )
  })

  test("shows 8 sids at most, then the number of sids not shown", () => {
    const matches = Array.from({ length: 11 }, (_, i) => ({
      sid: `ab-${String(i).padStart(2, "0")}`,
    }))
    const text = ambiguousSessionPrefixText("ab", matches)
    expect(text).toContain("11 sessions match: ab-00, ")
    expect(text).toContain("ab-07, and 3 more. Use a longer prefix or the full id.")
    expect(text).not.toContain("ab-08")
  })
})

describe("sessionTargetFailureText", () => {
  test("an ambiguous prefix gets the ambiguous text, not the text for `last`", () => {
    const matches = [
      { sid: "ab-1", createdAt: "2026-01-01T00:00:00Z", cwd: "/w", model: "m" },
      { sid: "ab-2", createdAt: "2026-01-01T00:00:00Z", cwd: "/w", model: "m" },
    ]
    const text = sessionTargetFailureText({ kind: "ambiguous", prefix: "ab", matches }, "none text")
    expect(text).toBe(ambiguousSessionPrefixText("ab", matches))
    expect(text).not.toContain("none text")
  })

  test("no saved session gets the text of the caller", () => {
    expect(sessionTargetFailureText({ kind: "none" }, "none text")).toBe("none text")
  })
})
