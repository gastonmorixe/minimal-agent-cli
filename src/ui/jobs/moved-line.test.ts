/**
 * Tests for the moved-to-background transcript line: every trigger, the
 * dim style and the fit at wide, 80 and narrow widths.
 */
import { describe, expect, it } from "bun:test"

import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { fits, plain, WIDTHS } from "./jobs.fixtures.ts"
import { describeTrigger, renderMovedLine } from "./moved-line.ts"
import type { JobTrigger } from "./types.ts"

const user: JobTrigger = { kind: "user", keyLabel: "ctrl+x" }
const policy: JobTrigger = { kind: "policy", afterMs: 60_000 }
const model: JobTrigger = { kind: "model" }

describe("describeTrigger", () => {
  it("names the user and the key", () => {
    expect(describeTrigger(user)).toBe("by you (ctrl+x)")
  })

  it("names the user without a key label", () => {
    expect(describeTrigger({ kind: "user" })).toBe("by you")
    expect(describeTrigger({ kind: "user", keyLabel: "  " })).toBe("by you")
  })

  it("names the /bg command as the key", () => {
    expect(describeTrigger({ kind: "user", keyLabel: "/bg" })).toBe("by you (/bg)")
  })

  it("shows the policy delay", () => {
    expect(describeTrigger(policy)).toBe("auto after 60s")
    expect(describeTrigger({ kind: "policy", afterMs: 90_000 })).toBe("auto after 90s")
    expect(describeTrigger({ kind: "policy", afterMs: 300_000 })).toBe("auto after 5m")
    expect(describeTrigger({ kind: "policy", afterMs: 500 })).toBe("auto after 500ms")
  })

  it("does not print a bad delay as a number", () => {
    expect(describeTrigger({ kind: "policy", afterMs: Number.NaN })).toBe("auto after a set time")
    expect(describeTrigger({ kind: "policy", afterMs: -1 })).toBe("auto after a set time")
  })

  it("names the model", () => {
    expect(describeTrigger(model)).toBe("asked by model")
  })

  it("removes control characters from the key label", () => {
    expect(describeTrigger({ kind: "user", keyLabel: "ctrl+x\x1b[31m\n" })).toBe("by you (ctrl+x)")
  })
})

describe("renderMovedLine", () => {
  const base = { id: "j8", elapsedMs: 14_000 }

  it("matches the design line for the user trigger", () => {
    const line = renderMovedLine({ ...base, trigger: user, columns: 120 })
    expect(plain(line)).toBe(
      "  ↗ moved to background as j8 · 14s · /jobs to view · by you (ctrl+x)",
    )
  })

  it("matches the design line for the policy trigger", () => {
    const line = renderMovedLine({ ...base, trigger: policy, columns: 120 })
    expect(plain(line)).toBe("  ↗ moved to background as j8 · 14s · /jobs to view · auto after 60s")
  })

  it("matches the design line for the model trigger", () => {
    const line = renderMovedLine({ ...base, trigger: model, columns: 120 })
    expect(plain(line)).toBe("  ↗ moved to background as j8 · 14s · /jobs to view · asked by model")
  })

  it("is dim, and closes the dim", () => {
    const line = renderMovedLine({ ...base, trigger: user, columns: 120 })
    expect(line.startsWith(ANSI_CODES.DIM)).toBe(true)
    expect(line.endsWith(ANSI_CODES.DIM_CLOSE)).toBe(true)
  })

  it("keeps the whole line at 80 columns for the longest trigger", () => {
    const line = renderMovedLine({ ...base, trigger: model, columns: 80 })
    expect(plain(line)).toContain("/jobs to view")
    expect(fits(line, 80)).toBe(true)
  })

  it("drops `/jobs to view` first at a narrow width", () => {
    const line = plain(renderMovedLine({ ...base, trigger: user, columns: 60 }))
    expect(line).toBe("  ↗ moved to background as j8 · 14s · by you (ctrl+x)")
  })

  it("drops the trigger, then the long words, when the room is short", () => {
    expect(plain(renderMovedLine({ ...base, trigger: user, columns: 42 }))).toBe(
      "  ↗ moved to background as j8 · 14s",
    )
    expect(plain(renderMovedLine({ ...base, trigger: user, columns: 30 }))).toBe(
      "  ↗ to bg as j8 · 14s",
    )
    expect(plain(renderMovedLine({ ...base, trigger: user, columns: 18 }))).toBe("  ↗ to bg as j8")
  })

  it("keeps the id at the narrowest width", () => {
    expect(plain(renderMovedLine({ ...base, trigger: user, columns: 12 }))).toContain("j8")
  })

  it("counts the time in minutes and hours", () => {
    const line = renderMovedLine({ id: "j12", elapsedMs: 3_900_000, trigger: model, columns: 160 })
    expect(plain(line)).toContain("as j12 · 1h05m ·")
  })

  it.each(WIDTHS)("never exceeds the width at %i columns", (columns) => {
    for (const trigger of [user, policy, model]) {
      expect(fits(renderMovedLine({ ...base, trigger, columns }), columns)).toBe(true)
    }
  })

  it("survives a wide id and a bad width", () => {
    const wide = renderMovedLine({
      id: "job-with-a-very-long-id-0000000001",
      elapsedMs: 1,
      trigger: model,
      columns: 20,
    })
    expect(fits(wide, 20)).toBe(true)
    const noWidth = renderMovedLine({ ...base, trigger: user, columns: Number.NaN })
    expect(fits(noWidth, 80)).toBe(true)
  })
})
