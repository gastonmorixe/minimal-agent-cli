import { describe, expect, test } from "bun:test"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { createQueueHold, createStaleGate, isTypedItem } from "./repl-rewind-hold.ts"
import { createHistorySettled, REWIND_ABORT } from "./repl-rewind-stop.ts"

const row = (extra: Partial<ReplQueueItem> = {}): ReplQueueItem => ({
  text: "hello",
  commitLines: [],
  ...extra,
})

test("isTypedItem has the rule of the queue restore", () => {
  expect(isTypedItem(row())).toBe(true)
  expect(isTypedItem(row({ source: "user" }))).toBe(true)
  expect(isTypedItem(row({ source: "command" }))).toBe(true)
  expect(isTypedItem(row({ source: "expand", commitLines: ["a"] }))).toBe(true)
  expect(isTypedItem(row({ source: "expand" }))).toBe(false)
  expect(isTypedItem(row({ source: "inject" }))).toBe(false)
  expect(isTypedItem(row({ source: "user", injectSource: "intercom" }))).toBe(false)
  expect(isTypedItem(row({ kind: "command" }))).toBe(false)
  expect(isTypedItem(row({ ownTurn: true }))).toBe(false)
})

// WP-L5 replaces these cases with the cases of the real hold, gate and stop.
describe("wave 0 stubs", () => {
  test("the hold holds nothing", () => {
    const hold = createQueueHold()
    const queue = [row({ source: "user" }), row({ source: "inject" })]
    hold.start(queue)
    expect(queue.some((item) => item.held)).toBe(false)
    expect(hold.nextIndex(queue)).toBe(0)
    expect(hold.nextIndex([])).toBe(-1)
    expect(hold.takeable(queue, 2)).toBe(2)
    expect(hold.bandText(queue, 80)).toBeNull()
    hold.end(queue)
    expect(queue).toHaveLength(2)
  })

  test("the stale gate never blocks", () => {
    const gate = createStaleGate(() => true)
    expect(gate.blocked()).toBe(false)
    expect(gate.notice()).toBeNull()
    expect(gate.isStaleError(new Error("x"))).toBe(false)
  })

  test("the settle wait ends at once and reports no settle", async () => {
    const settled = createHistorySettled()
    settled.resolve()
    expect(await settled.wait(10_000)).toBe(false)
    expect(REWIND_ABORT).toEqual({ kind: "programmatic", tag: "rewind" })
  })
})
