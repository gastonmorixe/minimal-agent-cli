import { describe, expect, test } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { CACHE_DID_SUMMARY, type CacheSummaryPayload } from "@minimal-agent/core/plugin-api"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { PALETTE } from "../../terminal-kit/palette.ts"
import {
  attachCacheSummaryRows,
  formatCacheSummaryRow,
  KEEP_THINKING_HINT_TEXT,
  parseCacheSummaryPayload,
  readThinkingHistoryStatus,
  shouldShowKeepThinkingReminder,
  type ThinkingHistoryHintState,
} from "./cache-summary-row.ts"
import { formatScrollbackTs } from "./scrollback.ts"

const AT = new Date(2026, 10, 18, 16, 49, 36).getTime()

/** A quiet summary: TTL expiry, no fixable miss. */
function summary(over: Partial<CacheSummaryPayload> = {}): CacheSummaryPayload {
  return {
    v: 1,
    sessionId: "s1",
    model: "claude-opus",
    origin: "https://api.anthropic.com",
    misses: 1,
    tokensLost: 48_213,
    costUSD: 0,
    topCause: "ttl_expired",
    topCategory: "external",
    loud: false,
    items: [],
    message: "Cache: 1 miss (48,213 tok), cause ttl_expired",
    at: AT,
    ...over,
  }
}

/** A loud summary eligible for the keep-thinking opt-in reminder. */
function keepThinkingSummary(over: Partial<CacheSummaryPayload> = {}): CacheSummaryPayload {
  return summary({
    loud: true,
    misses: 3,
    topCause: "thinking_older_entry",
    topCategory: "fixable",
    costUSD: 4.5,
    strategy: "keep_thinking_history",
    modelSupportsKeepThinking: true,
    message: "Cache: 3 misses (300,000 tok), about $4.50, cause thinking_older_entry",
    ...over,
  })
}

const ELIGIBLE_STATE: ThinkingHistoryHintState = {
  mode: "strip",
  modelAllowsKeep: true,
  fallbackLatched: false,
}

const plain = (p: CacheSummaryPayload, columns?: number): string =>
  stripAnsi(formatCacheSummaryRow(p, columns !== undefined ? { columns } : {}))

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe("formatCacheSummaryRow", () => {
  test("quiet summary: hollow glyph, dim body, warning color", () => {
    const row = formatCacheSummaryRow(summary())
    expect(stripAnsi(row)).toBe(
      `  ◇ cache Cache: 1 miss (48,213 tok), cause ttl_expired · ${formatScrollbackTs(AT)}`,
    )
    expect(row).toContain(`${PALETTE.gold}◇`)
    expect(row).toContain(`${PALETTE.gold}cache`)
    expect(row).not.toContain("\n")
  })

  test("loud summary: solid glyph and a normal body", () => {
    const row = formatCacheSummaryRow(
      summary({
        loud: true,
        misses: 18,
        topCause: "thinking_older_entry",
        topCategory: "fixable",
        costUSD: 40,
        message: "Cache: 18 misses (2,500,000 tok), about $40, cause thinking_older_entry",
      }),
    )
    expect(stripAnsi(row)).toContain("◆ cache Cache: 18 misses")
    expect(row).toContain(`${PALETTE.gold}◆`)
  })

  test("a summary of another session is labeled with its first 8 chars", () => {
    const row = plain(summary(), undefined)
    expect(row).not.toContain("session s1")
    expect(
      stripAnsi(formatCacheSummaryRow(summary(), { ownSessionId: "other-session-id" })),
    ).toContain("session s1")
    expect(
      stripAnsi(
        formatCacheSummaryRow(summary({ sessionId: "own-session-id" }), {
          ownSessionId: "own-session-id",
        }),
      ),
    ).not.toContain("session own")
  })

  test("the row is never wider than the terminal", () => {
    for (const columns of [4, 8, 12, 20, 40, 80]) {
      const row = formatCacheSummaryRow(
        summary({
          message: "Cache: 18 misses (2,500,000 tok), about $40, cause thinking_older_entry",
        }),
        { columns },
      )
      expect(displayWidth(row)).toBeLessThan(columns)
    }
  })

  test("shows keep-thinking reminder with all three opt-in options when eligible", () => {
    const row = formatCacheSummaryRow(keepThinkingSummary(), {
      ownSessionId: "s1",
      thinkingHistory: ELIGIBLE_STATE,
    })
    const lines = row.split("\n")
    expect(lines).toHaveLength(2)
    expect(lines[1]).toContain(`${PALETTE.gold}╰`)
    const hintPlain = stripAnsi(lines[1] ?? "")
    expect(hintPlain).toBe(`  ╰ ${KEEP_THINKING_HINT_TEXT}`)
    expect(hintPlain).toContain("--thinking-history keep")
    expect(hintPlain).toContain("MINIMAL_AGENT_THINKING_HISTORY=keep")
    expect(hintPlain).toContain('"thinkingHistory": "keep"')
    expect(hintPlain).toContain("config.jsonc")
  })

  test("omits reminder when strategy is absent or inspected_by_owner", () => {
    const noStrategy = formatCacheSummaryRow(keepThinkingSummary({ strategy: undefined }), {
      thinkingHistory: ELIGIBLE_STATE,
    })
    const inspected = formatCacheSummaryRow(
      keepThinkingSummary({ strategy: "inspected_by_owner" }),
      { thinkingHistory: ELIGIBLE_STATE },
    )
    expect(noStrategy).not.toContain("\n")
    expect(inspected).not.toContain("\n")
  })

  test("omits reminder when mode is keep", () => {
    const row = formatCacheSummaryRow(keepThinkingSummary(), {
      thinkingHistory: { ...ELIGIBLE_STATE, mode: "keep" },
    })
    expect(row).not.toContain("\n")
  })

  test("omits reminder when fallbackLatched is true", () => {
    const row = formatCacheSummaryRow(keepThinkingSummary(), {
      thinkingHistory: { ...ELIGIBLE_STATE, fallbackLatched: true },
    })
    expect(row).not.toContain("\n")
  })

  test("omits reminder when model does not allow keep or payload marks unsupported", () => {
    const modelNoKeep = formatCacheSummaryRow(keepThinkingSummary(), {
      thinkingHistory: { ...ELIGIBLE_STATE, modelAllowsKeep: false },
    })
    const payloadUnsupported = formatCacheSummaryRow(
      keepThinkingSummary({ modelSupportsKeepThinking: false }),
      { thinkingHistory: ELIGIBLE_STATE },
    )
    expect(modelNoKeep).not.toContain("\n")
    expect(payloadUnsupported).not.toContain("\n")
  })

  test("omits reminder when thinkingHistory state is omitted", () => {
    const row = formatCacheSummaryRow(keepThinkingSummary())
    expect(row).not.toContain("\n")
  })

  test("omits reminder for another session", () => {
    const row = formatCacheSummaryRow(keepThinkingSummary({ sessionId: "sub-12345678" }), {
      ownSessionId: "own-session",
      thinkingHistory: ELIGIBLE_STATE,
    })
    expect(row).not.toContain("\n")
    expect(stripAnsi(row)).toContain("session sub-1234")
  })

  test("wrapped reminder respects width across narrow and normal terminals", () => {
    for (const columns of [4, 8, 12, 20, 40, 80, 120]) {
      const rendered = formatCacheSummaryRow(keepThinkingSummary(), {
        columns,
        ownSessionId: "s1",
        thinkingHistory: ELIGIBLE_STATE,
      })
      const lines = rendered.split("\n")
      for (const line of lines) {
        expect(displayWidth(line)).toBeLessThan(columns)
      }
      if (columns === 80 || columns === 120) {
        expect(lines.length).toBeGreaterThanOrEqual(2)
        expect(lines.length).toBeLessThanOrEqual(4)
        const plainText = stripAnsi(rendered)
        expect(plainText).toContain("--thinking-history keep")
        expect(plainText).toContain("MINIMAL_AGENT_THINKING_HISTORY=keep")
        expect(plainText).toContain('"thinkingHistory": "keep"')
        expect(plainText).toContain("config.jsonc")
        expect(lines[1]).toContain(`${PALETTE.gold}╰`)
        for (let i = 2; i < lines.length; i++) {
          expect(stripAnsi(lines[i] ?? "").startsWith("    ")).toBe(true)
        }
      }
    }
  })
})

describe("shouldShowKeepThinkingReminder", () => {
  test("returns true only when all conditions hold", () => {
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary(), {
        ownSessionId: "s1",
        thinkingHistory: ELIGIBLE_STATE,
      }),
    ).toBe(true)
    // Omitted modelSupportsKeepThinking is allowed (only explicit false blocks).
    expect(
      shouldShowKeepThinkingReminder(
        keepThinkingSummary({ modelSupportsKeepThinking: undefined }),
        { ownSessionId: "s1", thinkingHistory: ELIGIBLE_STATE },
      ),
    ).toBe(true)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary({ strategy: "inspected_by_owner" }), {
        thinkingHistory: ELIGIBLE_STATE,
      }),
    ).toBe(false)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary(), {
        ownSessionId: "other",
        thinkingHistory: ELIGIBLE_STATE,
      }),
    ).toBe(false)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary({ modelSupportsKeepThinking: false }), {
        thinkingHistory: ELIGIBLE_STATE,
      }),
    ).toBe(false)
    expect(shouldShowKeepThinkingReminder(keepThinkingSummary(), {})).toBe(false)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary(), {
        thinkingHistory: { ...ELIGIBLE_STATE, mode: "keep" },
      }),
    ).toBe(false)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary(), {
        thinkingHistory: { ...ELIGIBLE_STATE, modelAllowsKeep: false },
      }),
    ).toBe(false)
    expect(
      shouldShowKeepThinkingReminder(keepThinkingSummary(), {
        thinkingHistory: { ...ELIGIBLE_STATE, fallbackLatched: true },
      }),
    ).toBe(false)
  })
})

describe("parseCacheSummaryPayload", () => {
  test("accepts a v1 summary and rejects another shape", () => {
    expect(parseCacheSummaryPayload(summary())).toEqual(summary())
    expect(parseCacheSummaryPayload(null)).toBeNull()
    expect(parseCacheSummaryPayload({ v: 2, misses: 1 })).toBeNull()
    expect(parseCacheSummaryPayload({ ...summary(), misses: "one" })).toBeNull()
    expect(parseCacheSummaryPayload({ ...summary(), topCategory: "other" })).toBeNull()
    expect(parseCacheSummaryPayload({ ...summary(), items: undefined })).toBeNull()
  })

  test("validates optional strategy and modelSupportsKeepThinking fields", () => {
    const keepPayload = keepThinkingSummary({
      strategy: "keep_thinking_history",
      modelSupportsKeepThinking: true,
    })
    expect(parseCacheSummaryPayload(keepPayload)).toEqual(keepPayload)

    const inspectedPayload = keepThinkingSummary({
      strategy: "inspected_by_owner",
      modelSupportsKeepThinking: false,
    })
    expect(parseCacheSummaryPayload(inspectedPayload)).toEqual(inspectedPayload)

    // An unknown value removes the field, not the row.
    for (const bad of [
      { strategy: "unknown_strategy" },
      { strategy: 123 },
      { modelSupportsKeepThinking: "yes" },
      { modelSupportsKeepThinking: 1 },
    ]) {
      expect(parseCacheSummaryPayload({ ...summary(), ...bad })).toStrictEqual(summary())
    }
  })
})

describe("attachCacheSummaryRows", () => {
  test("writes one row for each summary and unsubscribes", async () => {
    const bus = new EventBus(() => {})
    const out: string[] = []
    const dispose = attachCacheSummaryRows(bus, (t) => out.push(t))
    bus.emit(CACHE_DID_SUMMARY, summary())
    bus.emit(CACHE_DID_SUMMARY, summary({ misses: 3 }))
    await flush()
    expect(out).toHaveLength(2)
    expect(out[0]?.endsWith("\n")).toBe(true)
    expect(stripAnsi(out[1] ?? "")).toContain("Cache: 1 miss")
    dispose()
    dispose() // idempotent
    bus.emit(CACHE_DID_SUMMARY, summary())
    await flush()
    expect(out).toHaveLength(2)
    bus.dispose()
  })

  test("ignores a malformed payload", async () => {
    const bus = new EventBus(() => {})
    const out: string[] = []
    const dispose = attachCacheSummaryRows(bus, (t) => out.push(t))
    bus.emit(CACHE_DID_SUMMARY, { v: 1, misses: "x" })
    bus.emit(CACHE_DID_SUMMARY, undefined)
    await flush()
    expect(out).toHaveLength(0)
    dispose()
    bus.dispose()
  })

  test("a core without getThinkingHistoryStatus gives the row with no reminder", async () => {
    const bus = new EventBus(() => {})
    const out: string[] = []
    const cores = [{}, undefined, { getThinkingHistoryStatus: () => ELIGIBLE_STATE }]
    let core: (typeof cores)[number]
    const dispose = attachCacheSummaryRows(bus, (t) => out.push(t), {
      ownSessionId: "s1",
      thinkingHistoryStatus: () => readThinkingHistoryStatus(core),
    })
    for (core of cores) {
      bus.emit(CACHE_DID_SUMMARY, keepThinkingSummary())
      await flush()
    }
    expect(out).toHaveLength(3)
    expect(out.map((t) => t.includes("--thinking-history keep"))).toEqual([false, false, true])
    dispose()
    bus.dispose()
  })

  test("reads thinkingHistoryStatus dynamically for each summary event", async () => {
    const bus = new EventBus(() => {})
    const out: string[] = []
    let status: ThinkingHistoryHintState | undefined = { ...ELIGIBLE_STATE }
    const dispose = attachCacheSummaryRows(bus, (t) => out.push(t), {
      ownSessionId: "s1",
      thinkingHistoryStatus: () => status,
    })

    // 1. Eligible -> shows reminder.
    bus.emit(CACHE_DID_SUMMARY, keepThinkingSummary())
    await flush()
    expect(stripAnsi(out[0] ?? "")).toContain("--thinking-history keep")

    // 2. Mode switches to keep -> reminder disappears.
    status = { ...ELIGIBLE_STATE, mode: "keep" }
    bus.emit(CACHE_DID_SUMMARY, keepThinkingSummary())
    await flush()
    expect(stripAnsi(out[1] ?? "")).not.toContain("--thinking-history keep")

    // 3. Model switches to one that does not allow keep -> reminder disappears.
    status = { ...ELIGIBLE_STATE, modelAllowsKeep: false }
    bus.emit(CACHE_DID_SUMMARY, keepThinkingSummary())
    await flush()
    expect(stripAnsi(out[2] ?? "")).not.toContain("--thinking-history keep")

    // 4. Fallback latched -> reminder disappears.
    status = { ...ELIGIBLE_STATE, fallbackLatched: true }
    bus.emit(CACHE_DID_SUMMARY, keepThinkingSummary())
    await flush()
    expect(stripAnsi(out[3] ?? "")).not.toContain("--thinking-history keep")

    dispose()
    bus.dispose()
  })
})
