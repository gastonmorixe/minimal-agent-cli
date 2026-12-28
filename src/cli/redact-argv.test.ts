import { describe, expect, test } from "bun:test"

import { isSubagentSpawnArgv } from "@minimal-agent/core/host/session-index"

import { MAX_SAVED_ARG_CHARS, redactArgv } from "./redact-argv.ts"

describe("redactArgv", () => {
  test("cuts the proxy key in both flag forms and keeps the other tokens", () => {
    const argv = ["bun", "ma", "--proxy-speedup-key", "s1", "--model", "m", "-p", "hi"]
    expect(redactArgv(argv)).toEqual([
      "bun",
      "ma",
      "--proxy-speedup-key",
      "[REDACTED]",
      "--model",
      "m",
      "-p",
      "[2 chars]",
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
        expect(redactArgv([flag, value, "-p", "a?b@c"])).toEqual([flag, saved, "-p", "[5 chars]"])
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
        expect(redactArgv([flag, value, "-p", "hi"])).toEqual([flag, saved, "-p", "[2 chars]"])
      }
      expect(redactArgv([flag, "--api-key", "sk-S"])).toEqual([flag, "--api-key", "[REDACTED]"])
    }
  })

  test("cuts the secret of a flag that is the value in the --flag=value form (R3)", () => {
    expect(redactArgv(["--endpoint=--api-key=sk-S"])).toEqual(["--endpoint=--api-key=[REDACTED]"])
  })

  test("keeps the tokens that the lineage backfill reads", () => {
    const argv = ["--api-key", "sk", "--session-id", "s1", "--startup-profile", "p", "--prompt=x?y"]
    expect(redactArgv(argv).slice(2, 6)).toEqual(argv.slice(2, 6))
    const profile = `/${"d".repeat(400)}/lead.profile.json`
    for (const prompt of [["--prompt", "secret task"], ["--prompt=secret task"]]) {
      for (const path of [["--startup-profile", profile], [`--startup-profile=${profile}`]]) {
        const saved = redactArgv(["bun", "ma", "--session-id", "s1", ...path, ...prompt])
        expect(isSubagentSpawnArgv(saved)).toBe(true)
        expect(saved.join(" ")).toContain(profile)
        expect(saved.join(" ")).not.toContain("secret")
      }
    }
  })

  test("saves the length of a prompt and not its text, in each flag form", () => {
    for (const [args, saved] of [
      [
        ["--prompt", "my secret"],
        ["--prompt", "[9 chars]"],
      ],
      [
        ["-p", "my secret"],
        ["-p", "[9 chars]"],
      ],
      [["--prompt=my secret=1"], ["--prompt=[11 chars]"]],
      [["-p=my secret"], ["-p=[9 chars]"]],
      [
        ["--prompt", ""],
        ["--prompt", "[0 chars]"],
      ],
      [
        ["--prompt", "--model=x"],
        ["--prompt", "[9 chars]"],
      ],
      [["--prompt"], ["--prompt"]],
      // A URL flag with no value: the prompt flag is in the place of the URL.
      [
        ["--endpoint", "--prompt=my secret"],
        ["--endpoint", "--prompt=[9 chars]"],
      ],
      [
        ["--endpoint", "--prompt", "my secret"],
        ["--endpoint", "--prompt", "[9 chars]"],
      ],
    ] as const) {
      expect(redactArgv(["bun", "ma", ...args])).toEqual(["bun", "ma", ...saved])
    }
  })

  test("saves the length of a value that a flag does not take", () => {
    for (const [args, saved] of [
      [["--debug=my secret"], ["--debug=[9 chars]"]],
      [["--unknown=my secret"], ["--unknown=[9 chars]"]],
      [
        ["--model=opus", "opus"],
        ["--model=opus", "[4 chars]"],
      ],
      [
        ["--api-key=sk", "sk"],
        ["--api-key=[REDACTED]", "[2 chars]"],
      ],
      // One token with a flag and its text, from a shell variable that was not split.
      [["--prompt my secret"], ["[18 chars]"]],
      [["--api-key sk-secret"], ["[19 chars]"]],
      [["-p my secret=1"], ["[14 chars]"]],
    ] as const) {
      expect(redactArgv(["bun", "ma", ...args])).toEqual(["bun", "ma", ...saved])
    }
  })

  test("saves the length of a prompt with no flag", () => {
    for (const [args, saved] of [
      [["my secret"], ["[9 chars]"]],
      [["secret"], ["[6 chars]"]],
      [
        ["fix", "it"],
        ["[3 chars]", "[2 chars]"],
      ],
      [
        ["-m", "opus", "my secret"],
        ["-m", "opus", "[9 chars]"],
      ],
      [
        ["--model=opus", "my secret", "--debug"],
        ["--model=opus", "[9 chars]", "--debug"],
      ],
      [
        ["resume", "last", "my secret"],
        ["resume", "last", "[9 chars]"],
      ],
    ] as const) {
      expect(redactArgv(["bun", "ma", ...args])).toEqual(["bun", "ma", ...saved])
    }
  })

  test("keeps a command, its operand, a flag value and the host mode args", () => {
    for (const args of [
      ["resume", "last"],
      ["sessions", "resume", "last"],
      ["--resume", "last", "--mode", "ask"],
      ["-m", "opus"],
      ["-"],
      ["--host-mode", "acp", "extra"],
    ]) {
      expect(redactArgv(["bun", "ma", ...args])).toEqual(["bun", "ma", ...args])
    }
  })

  test("cuts each other long token and gives the number of missing characters", () => {
    const long = "x".repeat(MAX_SAVED_ARG_CHARS + 44)
    const cut = `${"x".repeat(MAX_SAVED_ARG_CHARS)}[+44 chars]`
    const whole = "x".repeat(MAX_SAVED_ARG_CHARS)
    expect(redactArgv(["bun", "ma", "--append-system-prompt", long])[3]).toBe(cut)
    expect(redactArgv(["bun", "ma", "--append-system-prompt", whole])[3]).toBe(whole)
    expect(redactArgv(["bun", "ma", `--system-prompt=${long}`])[2]).toEndWith("chars]")
  })

  test("a flag with no value at the end stays as it is", () => {
    expect(redactArgv(["ma", "--proxy-speedup-key"])).toEqual(["ma", "--proxy-speedup-key"])
  })
})
