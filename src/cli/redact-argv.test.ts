import { describe, expect, test } from "bun:test"

import { redactArgv } from "./redact-argv.ts"

describe("redactArgv", () => {
  test("cuts the proxy key in both flag forms and keeps every other token", () => {
    const argv = ["bun", "ma", "--proxy-speedup-key", "s1", "--model", "m", "-p", "hi"]
    expect(redactArgv(argv)).toEqual([
      "bun",
      "ma",
      "--proxy-speedup-key",
      "[REDACTED]",
      "--model",
      "m",
      "-p",
      "hi",
    ])
    expect(redactArgv(["--proxy-speedup-key=-s2", "--proxy-speedup-endpoint=u"])).toEqual([
      "--proxy-speedup-key=[REDACTED]",
      "--proxy-speedup-endpoint=u",
    ])
    expect(argv[3]).toBe("s1")
  })

  test("cuts the --api-key value in both flag forms, also after --host-mode (F3)", () => {
    const argv = ["ma", "--api-key", "sk-1", "--host-mode", "acp", "--api-key=sk-2", "--api-key"]
    expect(redactArgv(argv)).toEqual([
      "ma",
      "--api-key",
      "[REDACTED]",
      "--host-mode",
      "acp",
      "--api-key=[REDACTED]",
      "--api-key",
    ])
  })

  test("cuts the userinfo, query and fragment of each URL flag (F4)", () => {
    for (const flag of ["--endpoint", "--proxy-speedup-endpoint", "--proxy-speedup-upstream"]) {
      for (const [value, saved] of [
        ["https://u:pw@h.example/v1?key=pw#pw", "https://h.example/v1"],
        ["http://h.example:8080/v1?key=pw", "http://h.example:8080/v1"],
        // Not an http(s) URL: the secret part has no known limits.
        ["https://u:pw@h:notaport", "[REDACTED]"],
        ["u:pw@h.example/v1", "[REDACTED]"],
        ["h.example/v1?key=pw", "[REDACTED]"],
        // No secret part: the value stays the same, byte for byte.
        ["https://h.example", "https://h.example"],
        ["h.example/v1", "h.example/v1"],
      ] as const) {
        expect(redactArgv([flag, value, "-p", "a?b@c"])).toEqual([flag, saved, "-p", "a?b@c"])
        expect(redactArgv([`${flag}=${value}`])).toEqual([`${flag}=${saved}`])
      }
    }
  })

  test("cuts the secret of a flag that is in the place of a URL value (R3)", () => {
    for (const flag of ["--endpoint", "--proxy-speedup-endpoint", "--proxy-speedup-upstream"]) {
      for (const [value, saved] of [
        ["--api-key=sk-S", "--api-key=[REDACTED]"],
        ["--proxy-speedup-key=sk-S", "--proxy-speedup-key=[REDACTED]"],
        ["--endpoint=https://u:sk-S@h.example/v1", "--endpoint=https://h.example/v1"],
        // Not a known flag: the rule for a URL value still applies.
        ["--u:sk-S@h.example", "[REDACTED]"],
        ["--x=https://u:sk-S@h.example", "[REDACTED]"],
        ["--model=m", "--model=m"],
      ] as const) {
        expect(redactArgv([flag, value, "-p", "hi"])).toEqual([flag, saved, "-p", "hi"])
      }
      expect(redactArgv([flag, "--api-key", "sk-S"])).toEqual([flag, "--api-key", "[REDACTED]"])
    }
  })

  test("cuts the secret of a flag that is the value in the --flag=value form (R3)", () => {
    expect(redactArgv(["--endpoint=--api-key=sk-S"])).toEqual(["--endpoint=--api-key=[REDACTED]"])
  })

  test("keeps the tokens that the lineage backfill reads", () => {
    const argv = ["--api-key", "sk", "--session-id", "s1", "--startup-profile", "p", "--prompt=x?y"]
    expect(redactArgv(argv).slice(2)).toEqual(argv.slice(2))
  })

  test("a flag with no value at the end stays as it is", () => {
    expect(redactArgv(["ma", "--proxy-speedup-key"])).toEqual(["ma", "--proxy-speedup-key"])
  })
})
