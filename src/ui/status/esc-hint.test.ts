/**
 * The hint block of the status bar after the first `Esc` (RW-002).
 *
 * @module ui/status/esc-hint.test
 */

import { describe, expect, test } from "bun:test"
import { createEscHint } from "./esc-hint.ts"

describe("createEscHint", () => {
  test("no block before a show", () => {
    const hint = createEscHint(() => 0)
    expect(hint.block()).toBeNull()
  })

  test("the block shows for `ms` milliseconds, then goes away", () => {
    let now = 1_000
    const hint = createEscHint(() => now)
    hint.show("Esc again to rewind", 500)
    expect(hint.block()).toBe("Esc again to rewind")
    now = 1_499
    expect(hint.block()).toBe("Esc again to rewind")
    now = 1_500
    expect(hint.block()).toBeNull()
    now = 9_000
    expect(hint.block()).toBeNull()
  })

  test("a new show replaces the text and starts the time again", () => {
    let now = 0
    const hint = createEscHint(() => now)
    hint.show("first", 500)
    now = 400
    hint.show("second", 500)
    now = 899
    expect(hint.block()).toBe("second")
    now = 900
    expect(hint.block()).toBeNull()
  })

  test("an empty text or a time of 0 shows nothing", () => {
    const hint = createEscHint(() => 0)
    hint.show("", 500)
    expect(hint.block()).toBeNull()
    hint.show("   ", 500)
    expect(hint.block()).toBeNull()
    hint.show("text", 0)
    expect(hint.block()).toBeNull()
    hint.show("text", -5)
    expect(hint.block()).toBeNull()
  })

  test("an empty show clears a block that is on the screen", () => {
    const hint = createEscHint(() => 0)
    hint.show("text", 500)
    hint.show("", 500)
    expect(hint.block()).toBeNull()
  })

  test("the block is one line with no control character", () => {
    const hint = createEscHint(() => 0)
    hint.show("  Esc again\n\tto \x1b[31mrewind\x1b[0m\x07  ", 500)
    expect(hint.block()).toBe("Esc again to rewind")
  })
})
