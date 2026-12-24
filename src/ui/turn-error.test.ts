import { afterEach, describe, expect, it } from "bun:test"

import { NoProviderCredentialsError } from "@minimal-agent/core/errors"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { errorText } from "../startup/core-text.ts"
import {
  errorCode,
  errorHint,
  formatFatalError,
  formatTurnError,
  setNativeProxyActive,
} from "./turn-error.ts"

describe("errorHint / errorCode", () => {
  it("reads hint and code from a ProviderError", () => {
    const err = new ProviderError("free tier blocked", "zen", {
      status: 403,
      hint: "run `ma provider zen login`",
      code: "zen.free_tier_gate",
    })
    expect(err.hint).toBe("run `ma provider zen login`")
    expect(err.code).toBe("zen.free_tier_gate")
    expect(errorHint(err)).toBe("run `ma provider zen login`")
    expect(errorCode(err)).toBe("zen.free_tier_gate")
  })

  it("duck types any thrown object with a string hint", () => {
    const vendored = Object.assign(new Error("boom"), { hint: "try again", code: "x.y" })
    expect(errorHint(vendored)).toBe("try again")
    expect(errorCode(vendored)).toBe("x.y")
    expect(errorHint({ hint: "plain object" })).toBe("plain object")
  })

  it("follows the cause chain", () => {
    const inner = Object.assign(new Error("inner"), { hint: "inner hint" })
    const outer = new Error("outer", { cause: inner })
    expect(errorHint(outer)).toBe("inner hint")
  })

  it("ignores missing, blank, and non-string hints", () => {
    expect(errorHint(new Error("x"))).toBeUndefined()
    expect(errorHint(Object.assign(new Error("x"), { hint: "  " }))).toBeUndefined()
    expect(errorHint(Object.assign(new Error("x"), { hint: 42 }))).toBeUndefined()
    expect(errorHint("a string")).toBeUndefined()
    expect(errorHint(null)).toBeUndefined()
  })
})

describe("formatTurnError", () => {
  it("renders the message line only when there is no hint", () => {
    expect(stripAnsi(formatTurnError(new Error("bad")))).toBe("\n  error bad\n")
  })

  it("renders the hint on its own dim line under the message", () => {
    const err = new ProviderError("free tier blocked", "zen", { hint: "log in first" })
    const out = formatTurnError(err)
    expect(stripAnsi(out)).toBe("\n  error free tier blocked\n        log in first\n")
    expect(out).toContain("\x1b[2m")
  })

  it("keeps a hint on one line", () => {
    const err = Object.assign(new Error("m"), { hint: "a\nb" })
    expect(stripAnsi(formatTurnError(err))).toBe("\n  error m\n        a b\n")
  })
})

describe("formatFatalError", () => {
  it("renders the fatal line, then the hint on its own dim line", () => {
    const err = new ProviderError("free tier blocked", "zen", { hint: "log in first" })
    expect(stripAnsi(formatFatalError(err))).toBe("fatal: free tier blocked\n  log in first")
    expect(formatFatalError(new Error("bad"))).toBe("fatal: bad")
  })
})

describe("hint for an old delta proxy", () => {
  const HINT =
    "The delta proxy is possibly 0.2.3 or older and does not forward a header that this " +
    "provider needs. Upgrade the proxy, or check the credential."
  /** The error that an adapter makes from the body of the delta proxy. */
  const upstreamError = (status: number, code: string) =>
    new Error(
      `Acme API ${status}: ${JSON.stringify({
        error: { code, message: "m", type: "upstream_error", upstream_status: status },
      })}`,
    )
  afterEach(() => setNativeProxyActive(false))

  it("shows for a 400 or 401 of the upstream in the native proxy form", () => {
    setNativeProxyActive(true)
    for (const err of [upstreamError(400, "MissingSessionID"), upstreamError(401, "401")]) {
      expect(stripAnsi(formatFatalError(err))).toBe(`fatal: ${err.message}\n  ${HINT}`)
      expect(stripAnsi(formatTurnError(err))).toBe(`\n  error ${err.message}\n        ${HINT}\n`)
    }
  })

  it("does not show with no native proxy", () => {
    const err = upstreamError(401, "401")
    expect(formatFatalError(err)).toBe(`fatal: ${err.message}`)
  })

  it("does not show for another cause, and the hint of the provider wins", () => {
    setNativeProxyActive(true)
    const others = [
      upstreamError(429, "rate_limit_exceeded"),
      new Error("Acme API 401: no mark of the proxy"),
      Object.assign(upstreamError(400, "context_length_exceeded"), { recovery: "compact" }),
    ]
    for (const err of others) expect(formatFatalError(err)).toBe(`fatal: ${err.message}`)
    const own = Object.assign(upstreamError(401, "401"), { hint: "log in first" })
    expect(stripAnsi(formatFatalError(own))).toBe(`fatal: ${own.message}\n  log in first`)
  })
})

describe("CoreError text", () => {
  const core = new NoProviderCredentialsError("acme", "model-a", [])

  it("formatTurnError shows the CLI text of a CoreError", () => {
    expect(core.message).toBe("")
    expect(stripAnsi(formatTurnError(core))).toBe(`\n  error ${errorText(core)}\n`)
  })

  it("formatFatalError shows the CLI text of a CoreError", () => {
    expect(formatFatalError(core)).toBe(`fatal: ${errorText(core)}`)
  })

  it("keeps the bytes of a plain Error", () => {
    expect(formatFatalError(new Error("plain"))).toBe("fatal: plain")
    expect(stripAnsi(formatTurnError(new Error("plain")))).toBe("\n  error plain\n")
  })
})
