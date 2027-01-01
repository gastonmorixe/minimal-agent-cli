import { expect, test } from "bun:test"
import { REWIND_UX_DEFAULT, rewindUxWish } from "./repl-rewind-flag.ts"

test("the env variable sets the wish, else the default does", () => {
  expect(rewindUxWish({ MINIMAL_AGENT_REWIND_UX: "1" })).toBe(true)
  expect(rewindUxWish({ MINIMAL_AGENT_REWIND_UX: "0" })).toBe(false)
  expect(rewindUxWish({})).toBe(REWIND_UX_DEFAULT)
  expect(rewindUxWish({ MINIMAL_AGENT_REWIND_UX: "yes" })).toBe(REWIND_UX_DEFAULT)
})
