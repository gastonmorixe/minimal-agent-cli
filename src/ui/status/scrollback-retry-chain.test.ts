/**
 * Unit tests for the retry-chain dedup of `ScrollbackDiagnosticSink`.
 * Core emits one `api.retry` and one `api.stream-stalled` warning for each
 * failed attempt. The message holds the attempt number and the delay. The
 * sink must show a chain of one error type as one block plus few counter
 * lines, not one block for each attempt.
 */

import { describe, expect, it } from "bun:test"
import { Facility, type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"

import { formatChainSpan, ScrollbackDiagnosticSink, scrollbackDedupKey } from "./scrollback.ts"

const T0 = Date.UTC(2026, 11, 15, 10, 48, 51, 0)

function strip(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "")
}

/** One `api.retry` warning, in the shape that core emits (retry.ts). */
function retry(attempt: number, type = "stream_idle", elapsedMs = 0): LogEvent {
  const attrs = {
    "error-type": type,
    "error-class": "transient",
    attempt,
    "delay-ms": 1500 * attempt,
    "elapsed-ms": elapsedMs,
    curve: "fast",
  }
  return {
    ts: T0 + elapsedMs,
    severity: Severity.Warning,
    facility: Facility.User,
    source: "api.retry",
    message: `${type}: fast retry, attempt ${attempt} after ${(1.5 * attempt).toFixed(1)}s, ${elapsedMs}ms elapsed`,
    structuredData: attrs,
    diagnostic: { source: "api.retry", level: "warn", attrs },
  } as LogEvent
}

function sinkAt(clock: { t: number }): { sink: ScrollbackDiagnosticSink; calls: string[] } {
  const calls: string[] = []
  const sink = new ScrollbackDiagnosticSink({
    write: (s) => void calls.push(s),
    now: () => clock.t,
  })
  return { sink, calls }
}

describe("scrollbackDedupKey: retry chain", () => {
  it("attempt N and attempt N+1 of the same error type give the same key", () => {
    expect(scrollbackDedupKey(retry(2, "stream_idle", 0))).toBe(
      scrollbackDedupKey(retry(14, "stream_idle", 1_125_000)),
    )
  })

  it("a different error type gives a different key", () => {
    expect(scrollbackDedupKey(retry(2, "stream_idle"))).not.toBe(
      scrollbackDedupKey(retry(2, "rate_limit")),
    )
  })

  it("a source out of the chain keeps the message in its key", () => {
    const a = { ...retry(2), source: "api.stream-error" }
    const b = { ...retry(3), source: "api.stream-error" }
    expect(scrollbackDedupKey(a)).not.toBe(scrollbackDedupKey(b))
  })
})

describe("ScrollbackDiagnosticSink: retry chain", () => {
  it("26 attempts 45 s apart give one block and few counter lines", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    for (let i = 0; i < 26; i++) {
      clock.t = T0 + i * 45_000
      sink.onEvent(retry(i + 2, "stream_idle", i * 45_000))
    }
    const all = calls.map(strip).join("")
    // one full block (one close arm)
    expect(all.match(/╰/g)).toHaveLength(1)
    // 19.5 min of chain, one counter line at most each 2 min
    expect(calls.length).toBeLessThanOrEqual(1 + 10)
    expect(all).toContain("stream_idle: attempt")
    expect(all).toContain("lost, still retrying")
  })

  it("the counter line shows the attempt, the lost time and the count", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    sink.onEvent(retry(2))
    clock.t = T0 + 125_000
    sink.onEvent(retry(5, "stream_idle", 125_000))
    const line = strip(calls[1] ?? "")
    expect(line).toContain("api.retry stream_idle: attempt 5, 2m 5s lost, still retrying")
    expect(line).toContain("×2")
  })

  it("the recovery notice ends the chain: the next failure is a full block", () => {
    const clock = { t: T0 }
    const { sink, calls } = sinkAt(clock)
    sink.onEvent(retry(2))
    sink.onEvent({
      ts: T0,
      severity: Severity.Notice,
      facility: Facility.User,
      source: "api.retry",
      message: "retry recovered",
      structuredData: { recovery: "true" },
    })
    sink.onEvent(retry(2))
    expect(calls.map(strip).join("").match(/╰/g)).toHaveLength(2)
  })

  it("dedupWindowMs=0 also turns the chain dedup off", () => {
    const calls: string[] = []
    const sink = new ScrollbackDiagnosticSink({
      write: (s) => void calls.push(s),
      now: () => T0,
      dedupWindowMs: 0,
    })
    sink.onEvent(retry(2))
    sink.onEvent(retry(3))
    expect(calls.map(strip).join("").match(/╰/g)).toHaveLength(2)
  })

  it("formatChainSpan", () => {
    expect(formatChainSpan(9_400)).toBe("9s")
    expect(formatChainSpan(1_125_000)).toBe("18m 45s")
    expect(formatChainSpan(3_723_000)).toBe("1h 2m 3s")
  })
})
