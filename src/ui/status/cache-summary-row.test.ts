import { describe, expect, test } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { CACHE_DID_SUMMARY, type CacheSummaryPayload } from "@minimal-agent/core/plugin-api"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { PALETTE } from "../../terminal-kit/palette.ts"
import {
  attachCacheSummaryRows,
  formatCacheSummaryRow,
  parseCacheSummaryPayload,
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
})
