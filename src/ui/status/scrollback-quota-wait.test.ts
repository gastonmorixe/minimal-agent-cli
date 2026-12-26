/**
 * Unit tests for quota waits in `ScrollbackDiagnosticSink` (review M2). A
 * quota wait is days long. It must never fold into a short-retry chain, and
 * each block must show the reset as a local date and time. A chain also ends
 * when the turn ends.
 */

import { describe, expect, it } from "bun:test"
import { Facility, type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"

import { attachRetryChainTurnEnd } from "../../startup/diagnostic-sinks.ts"
import { formatQuotaReset, formatTimeLeft } from "./format.ts"
import {
  isQuotaWaitEvent,
  isRetryChainEvent,
  ScrollbackDiagnosticSink,
  scrollbackDedupKey,
} from "./scrollback.ts"

/** Local time: Sat 19 Dec 2026 07:38. */
const T0 = new Date(2026, 11, 19, 7, 38, 0).getTime()
/** Local time: Sat 19 Dec 2026 18:38, 11 h after T0. */
const RESET = new Date(2026, 11, 19, 18, 38, 0).getTime()

function strip(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "")
}

function warn(attrs: Record<string, string | number>, ts = T0): LogEvent {
  return {
    ts,
    severity: Severity.Warning,
    facility: Facility.User,
    source: "api.retry",
    message: `rate_limit_error: attempt ${attrs.attempt}`,
    structuredData: attrs,
    diagnostic: { source: "api.retry", level: "warn", attrs },
  } as LogEvent
}

const shortRetry = (attempt: number): LogEvent =>
  warn({ "error-type": "rate_limit_error", attempt, curve: "slow" })
const quotaWait = (attempt: number): LogEvent =>
  warn({ "error-type": "rate_limit_error", attempt, curve: "quota", "reset-at": RESET })

function sinkAt(clock: { t: number }): { sink: ScrollbackDiagnosticSink; calls: string[] } {
  const calls: string[] = []
  const sink = new ScrollbackDiagnosticSink({
    write: (s) => void calls.push(s),
    now: () => clock.t,
  })
  return { sink, calls }
}

describe("formatQuotaReset", () => {
  it("gives the local weekday, date, time and the time left", () => {
    expect(formatQuotaReset(RESET, T0)).toBe("Sat 19 Dec 18:38 (11h 0m)")
    const fiveDays = new Date(2026, 11, 20, 18, 38, 0).getTime()
    expect(formatQuotaReset(fiveDays, fiveDays - (5 * 86_400 + 11 * 3600) * 1000)).toBe(
      "Sun 20 Dec 18:38 (5d 11h)",
    )
  })

  it("gives no NaN for a reset time outside the Date range", () => {
    expect(formatQuotaReset(9e15, T0)).toBe("an unknown time")
    expect(formatQuotaReset(Number.NaN, T0)).toBe("an unknown time")
  })

  it("formatTimeLeft clamps a past or bad span to 0s", () => {
    expect(formatTimeLeft(-5)).toBe("0s")
    expect(formatTimeLeft(Number.NaN)).toBe("0s")
    expect(formatTimeLeft(125_000)).toBe("2m 5s")
  })
})

describe("scrollbackDedupKey: curve and phase", () => {
  it("two curves of one error type give different keys", () => {
    const fast = warn({ "error-type": "stream_idle", attempt: 2, curve: "fast" })
    const slow = warn({ "error-type": "stream_idle", attempt: 2, curve: "slow" })
    expect(scrollbackDedupKey(fast)).not.toBe(scrollbackDedupKey(slow))
  })

  it("two stall phases give different keys", () => {
    const a = warn({ "error-type": "stream_idle", attempt: 2, curve: "fast", phase: "pre_stream" })
    const b = warn({ "error-type": "stream_idle", attempt: 2, curve: "fast", phase: "mid_stream" })
    expect(scrollbackDedupKey(a)).not.toBe(scrollbackDedupKey(b))
  })

  it("a quota wait is not a chain event, by curve, by reset-at or by phase", () => {
    expect(isRetryChainEvent(quotaWait(2))).toBe(false)
    expect(isQuotaWaitEvent(warn({ "error-type": "x", attempt: 2, "reset-at": RESET }))).toBe(true)
    expect(
      isQuotaWaitEvent(warn({ "error-type": "x", attempt: 2, phase: "waiting_for_quota" })),
    ).toBe(true)
    expect(isRetryChainEvent(shortRetry(2))).toBe(true)
  })
})

describe("ScrollbackDiagnosticSink: quota wait", () => {
  it("a quota wait after short 429 retries paints a full block with the reset", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    sink.onEvent(shortRetry(2))
    sink.onEvent(shortRetry(3))
    clock.t = T0 + 200_000
    sink.onEvent(shortRetry(4))
    sink.onEvent(quotaWait(5))
    const last = strip(calls.at(-1) ?? "")
    expect(last).toContain("╰")
    expect(last).not.toContain("still retrying")
    expect(last).toContain("waiting for quota reset at Sat 19 Dec 18:38 (10h 56m)")
  })

  it("two quota waits in a row each paint a full block", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    sink.onEvent(quotaWait(2))
    sink.onEvent(quotaWait(3))
    expect(calls.map(strip).join("").match(/╰/g)).toHaveLength(2)
  })
})

describe("ScrollbackDiagnosticSink: turn end", () => {
  it("endTurn ends the chain: the next failure is a full block", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    sink.onEvent(shortRetry(2))
    sink.endTurn()
    sink.onEvent(shortRetry(2))
    expect(calls.map(strip).join("").match(/╰/g)).toHaveLength(2)
  })

  it("attachRetryChainTurnEnd ends the chain on turn.didEnd and turn.aborted", () => {
    const listeners = new Map<string, (payload: unknown) => unknown>()
    let removed = 0
    const hooks = {
      on: (channel: string, fn: (payload: unknown) => unknown) => {
        listeners.set(channel, fn)
        return () => void removed++
      },
    }
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    const off = attachRetryChainTurnEnd(sink, hooks)
    expect([...listeners.keys()]).toEqual(["turn.didEnd", "turn.aborted"])
    for (const fire of listeners.values()) {
      sink.onEvent(shortRetry(2))
      fire(undefined)
    }
    expect(calls.map(strip).join("").match(/╰/g)).toHaveLength(2)
    off()
    expect(removed).toBe(2)
    expect(attachRetryChainTurnEnd(null, hooks)()).toBeUndefined()
  })
})
