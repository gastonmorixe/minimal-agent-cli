/**
 * The retry of an empty reply, in the status row and in the human print line.
 * With no `detail`, the text shows the cause code as before.
 *
 * @module startup/empty-reply-status.test
 */

import { expect, it } from "bun:test"

import { renderHumanProgressLine } from "../print-mode.ts"

import { statusRowFor } from "./host-ports.ts"

const WAIT = {
  phase: "retrying",
  attempt: 3,
  nextDelayMs: 2500,
  cause: "stream_closed_without_terminal",
} as const
const EMPTY = { ...WAIT, detail: "empty_reply" } as const

it("the status row says that the server sent an empty reply", () => {
  expect(statusRowFor(EMPTY).label).toBe(
    "Retrying after the server sent an empty reply (attempt 3) — sleeping 2.5s…",
  )
  expect(statusRowFor(WAIT).label).toBe(
    "Retrying after stream_closed_without_terminal (attempt 3) — sleeping 2.5s…",
  )
})

it("the print line says it too, and a heartbeat still gives no line", () => {
  expect(renderHumanProgressLine({ type: "status", ...EMPTY })).toBe(
    "· retrying, attempt 3 in 2.5s (the server sent an empty reply)",
  )
  expect(renderHumanProgressLine({ type: "status", ...WAIT })).toBe(
    "· retrying, attempt 3 in 2.5s (stream_closed_without_terminal)",
  )
  expect(renderHumanProgressLine({ type: "status", ...EMPTY, heartbeat: true })).toBe("")
})
