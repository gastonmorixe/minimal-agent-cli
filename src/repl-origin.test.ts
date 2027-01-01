import { describe, expect, test } from "bun:test"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { originOfItem, originOfItems } from "./repl-origin.ts"

const row = (extra: Partial<ReplQueueItem> = {}): ReplQueueItem => ({
  text: "hello",
  commitLines: [],
  ...extra,
})

describe("originOfItem", () => {
  test("a typed row keeps its source", () => {
    expect(originOfItem(row({ source: "user" }))).toEqual({ source: "user" })
    expect(originOfItem(row({ source: "expand" }))).toEqual({ source: "expand" })
    expect(originOfItem(row({ source: "command" }))).toEqual({ source: "command" })
  })

  test("recovery and continue keep their source", () => {
    expect(originOfItem(row({ source: "recovery" }))).toEqual({ source: "recovery" })
    expect(originOfItem(row({ source: "continue" }))).toEqual({ source: "continue" })
  })

  test("an inject row has its label", () => {
    expect(originOfItem(row({ source: "inject", injectSource: "cron:daily" }))).toEqual({
      source: "inject",
      injectSource: "cron:daily",
    })
    expect(originOfItem(row({ source: "inject" }))).toEqual({ source: "inject" })
  })

  test("a row with no source is inject when it has an inject label or a schedule", () => {
    expect(originOfItem(row({ injectSource: "intercom" }))).toEqual({
      source: "inject",
      injectSource: "intercom",
    })
    const schedule = { id: "a", instanceKey: "b", delivery: "all" as const, triggeredAt: 1 }
    expect(originOfItem(row({ schedule }))).toEqual({ source: "inject" })
  })

  test("a row with no source and no inject field is user, or command for a slash line", () => {
    expect(originOfItem(row())).toEqual({ source: "user" })
    expect(originOfItem(row({ kind: "command" }))).toEqual({ source: "command" })
  })

  test("the label has 64 characters maximum", () => {
    const origin = originOfItem(row({ source: "inject", injectSource: "x".repeat(80) }))
    expect(origin.injectSource).toBe("x".repeat(64))
  })
})

describe("originOfItems", () => {
  test("a mixed list takes the first group", () => {
    const typed = row({ source: "user" })
    const report = row({ source: "inject", injectSource: "bgjob:1" })
    const other = row({ source: "inject", injectSource: "bgjob:2" })
    expect(originOfItems([typed, report])).toEqual({ source: "user" })
    expect(originOfItems([report, other, typed])).toEqual({
      source: "inject",
      injectSource: "bgjob:1",
    })
  })

  test("an empty list is user", () => {
    expect(originOfItems([])).toEqual({ source: "user" })
  })
})
