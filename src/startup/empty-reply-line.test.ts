/**
 * The stderr line of the event routes for a retry after an empty reply.
 *
 * @module startup/empty-reply-line.test
 */

import { expect, it } from "bun:test"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { emptyReplyLines } from "./empty-reply-line.ts"

const wait = (attempt: number, more: object = {}) =>
  ({
    type: "status",
    phase: "retrying",
    attempt,
    nextDelayMs: 2500,
    cause: "stream_closed_without_terminal",
    detail: "empty_reply",
    ...more,
  }) as AgentEvent

function setup() {
  let now = 0
  const lines: string[] = []
  const see = emptyReplyLines(
    (line) => lines.push(line),
    () => now,
  )
  return { lines, see, pass: (ms: number) => void (now += ms) }
}

it("the first retry gives the line of the text route", () => {
  const { lines, see } = setup()
  see(wait(2))
  expect(lines).toEqual(["· retrying, attempt 2 in 2.5s (the server sent an empty reply)\n"])
})

it("a repeat gives one line at most each 2 minutes", () => {
  const { lines, see, pass } = setup()
  for (let attempt = 2; attempt < 62; attempt++) {
    see(wait(attempt))
    pass(10_000)
  }
  expect(lines).toHaveLength(5)
  expect(lines[1]).toContain("attempt 14 ")
})

it("a new turn starts again", () => {
  const { lines, see } = setup()
  see(wait(2))
  see({ type: "turn_started", turn: 2 } as AgentEvent)
  see(wait(2))
  expect(lines).toHaveLength(2)
})

it("a reply that closed with no answer gives the line too, also in a long chain", () => {
  const { lines, see, pass } = setup()
  for (const [i, seconds] of [2, 4, 8, 16, 32, 60, 60, 60, 60].entries()) {
    see(wait(i + 2, { detail: undefined, nextDelayMs: seconds * 1000 }))
    pass(seconds * 1000)
  }
  const cause = "(stream_closed_without_terminal)\n"
  expect(lines).toEqual([
    `· retrying, attempt 2 in 2.0s ${cause}`,
    `· retrying, attempt 8 in 60.0s ${cause}`,
    `· retrying, attempt 10 in 60.0s ${cause}`,
  ])
})

it("no other event gives a line", () => {
  const { lines, see } = setup()
  for (const cause of ["network_error", "rate_limit_error", "api_error", undefined]) {
    see(wait(2, { detail: undefined, cause }))
  }
  // The stop after the last retry has the same cause. The output has its error.
  see(wait(2, { detail: undefined, phase: "waiting_for_host" }))
  see(wait(2, { heartbeat: true }))
  see({ type: "status", phase: "sending" } as AgentEvent)
  expect(lines).toEqual([])
})
