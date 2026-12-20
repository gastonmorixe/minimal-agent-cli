/**
 * Tests for `--proxy-speedup-endpoint`, `--proxy-speedup-key`, and
 * `--proxy-speedup-surface` (and their `MINIMAL_AGENT_PROXY_SPEEDUP_*` env vars).
 *
 * @module cli/proxy-speedup-flags.test
 */

import { describe, expect, test } from "bun:test"

import { publishSessionEnv } from "../startup/session-env.ts"
import { normalizeArgs } from "./cli-args.ts"
import { extractPromptFromArgs } from "./extract-prompt.ts"
import { CliFlagError, parseCliOptions } from "./parse-argv.ts"

const NO_ENV = {} as const
const NO_CFG = {} as const
const NOOP_FORMATTER = (_raw: string): string[] => []

describe("proxy speedup flags", () => {
  test("--proxy-speedup-endpoint with --model routes through generic-endpoint and openai-chat-delta", () => {
    const opts = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1/chat/completions",
        "--model",
        "claude-opus-4-6",
      ]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(opts.provider).toBe("generic-endpoint")
    expect(opts.model).toBe("claude-opus-4-6")
    expect(opts.endpoint).toBe("https://delta.example.com/v1/chat/completions")
    expect(opts.format).toBe("openai-chat-delta")
    expect(opts.apiKey).toBeUndefined()
  })

  test("--proxy-speedup-endpoint overrides generic endpoint flags, env vars, and userConfig", () => {
    const env = {
      MINIMAL_AGENT_PROVIDER: "anthropic",
      MINIMAL_AGENT_ENDPOINT: "http://env-endpoint/v1",
      MINIMAL_AGENT_FORMAT: "openai-chat",
      MINIMAL_AGENT_SURFACE: "openai-responses",
    }
    const cfg = {
      provider: "compute-cheap",
      model: "cfg-model",
      endpoint: "http://cfg-endpoint/v1",
      format: "anthropic-messages",
    } as const
    const opts = parseCliOptions(
      normalizeArgs([
        "--provider",
        "compute-cheap",
        "--model",
        "gpt-5",
        "--endpoint",
        "http://cli-endpoint/v1",
        "--format",
        "openai-chat",
        "--surface",
        "openai-responses",
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
      ]),
      cfg,
      env,
      NOOP_FORMATTER,
    )
    expect(opts.provider).toBe("generic-endpoint")
    expect(opts.model).toBe("gpt-5")
    expect(opts.endpoint).toBe("https://delta.example.com/v1")
    expect(opts.format).toBe("openai-chat-delta")
  })

  test("--proxy-speedup-surface overrides the default openai-chat-delta surface", () => {
    const opts = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-surface",
        "custom-delta-surface",
      ]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(opts.provider).toBe("generic-endpoint")
    expect(opts.endpoint).toBe("https://delta.example.com/v1")
    expect(opts.format).toBe("custom-delta-surface")
  })

  test("--proxy-speedup-key isolates auth from --api-key, env, and userConfig (H1)", () => {
    const env = {
      MINIMAL_AGENT_API_KEY: "sk-env-generic",
      MINIMAL_AGENT_AUTH_TYPE: "custom-header",
      MINIMAL_AGENT_AUTH_HEADER: "X-Legacy-Key",
    }
    const cfg = {
      apiKey: "sk-cfg-generic",
      authType: "none",
      authHeader: "X-Cfg-Key",
    } as const

    const withSpeedupKey = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--api-key",
        "sk-cli-generic",
        "--auth-type",
        "custom-header",
        "--auth-header",
        "X-Cli-Key",
        "--proxy-speedup-key",
        "sk-delta-secret",
      ]),
      cfg,
      env,
      NOOP_FORMATTER,
    )
    expect(withSpeedupKey.apiKey).toBe("sk-delta-secret")
    expect(withSpeedupKey.authType).toBe("bearer")
    expect(withSpeedupKey.authHeader).toBeUndefined()

    const withoutSpeedupKey = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      { apiKey: "sk-cfg-generic", authType: "api-key", authHeader: "X-Cfg-Key" },
      env,
      NOOP_FORMATTER,
    )
    expect(withoutSpeedupKey.apiKey).toBeUndefined()
    expect(withoutSpeedupKey.authType).toBe("none")
    expect(withoutSpeedupKey.authHeader).toBeUndefined()

    const cfgCustomHeader = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-key",
        "sk-delta-secret",
      ]),
      { authType: "custom-header", authHeader: "X-Other" },
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(cfgCustomHeader.apiKey).toBe("sk-delta-secret")
    expect(cfgCustomHeader.authType).toBe("bearer")
    expect(cfgCustomHeader.authHeader).toBeUndefined()
  })

  test("MINIMAL_AGENT_PROXY_SPEEDUP_* env vars resolve endpoint, key, surface, and provider (H2)", () => {
    const env = {
      MINIMAL_AGENT_PROVIDER: "anthropic",
      MINIMAL_AGENT_ENDPOINT: "http://env-generic/v1",
      MINIMAL_AGENT_FORMAT: "openai-chat",
      MINIMAL_AGENT_AUTH_TYPE: "api-key",
      MINIMAL_AGENT_API_KEY: "sk-generic",
      MINIMAL_AGENT_AUTH_HEADER: "X-Generic",
      MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "https://env-delta.example.com/v1",
      MINIMAL_AGENT_PROXY_SPEEDUP_KEY: "sk-env-delta",
      MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE: "env-delta-surface",
    }
    const cfg = {
      provider: "openai",
      format: "openai-responses",
      providerModel: "cfg-upstream-model",
      effortLevels: ["low", "high"],
    }

    const fromEnv = parseCliOptions([], cfg, env, NOOP_FORMATTER)
    expect(fromEnv.provider).toBe("generic-endpoint")
    expect(fromEnv.endpoint).toBe("https://env-delta.example.com/v1")
    expect(fromEnv.format).toBe("env-delta-surface")
    expect(fromEnv.authType).toBe("bearer")
    expect(fromEnv.apiKey).toBe("sk-env-delta")
    expect(fromEnv.authHeader).toBeUndefined()
    expect(fromEnv.providerModel).toBeUndefined()
    expect(fromEnv.effortLevels).toBeUndefined()

    // Opting out via --provider keeps non-proxy resolution clean (no proxy overrides).
    const optOut = parseCliOptions(
      normalizeArgs(["--provider", "anthropic", "--model", "claude-opus-4-6"]),
      cfg,
      env,
      NOOP_FORMATTER,
    )
    expect(optOut.provider).toBe("anthropic")
    expect(optOut.model).toBe("claude-opus-4-6")
    expect(optOut.endpoint).toBe("http://env-generic/v1")
    expect(optOut.format).toBe("openai-chat")
    expect(optOut.authType).toBe("api-key")
    expect(optOut.apiKey).toBe("sk-generic")
    expect(optOut.authHeader).toBe("X-Generic")
    expect(optOut.providerModel).toBe("cfg-upstream-model")
    expect(optOut.effortLevels).toEqual(["low", "high"])

    // Opting out with no generic endpoint config leaves endpoint/format/apiKey undefined.
    const cleanOptOut = parseCliOptions(
      normalizeArgs(["--provider", "anthropic", "--model", "claude-opus-4-6"]),
      NO_CFG,
      {
        MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "https://env-delta.example.com/v1",
        MINIMAL_AGENT_PROXY_SPEEDUP_KEY: "sk-env-delta",
        MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE: "env-delta-surface",
      },
      NOOP_FORMATTER,
    )
    expect(cleanOptOut.provider).toBe("anthropic")
    expect(cleanOptOut.endpoint).toBeUndefined()
    expect(cleanOptOut.format).toBeUndefined()
    expect(cleanOptOut.authType).toBeUndefined()
    expect(cleanOptOut.apiKey).toBeUndefined()

    const cliForcesGeneric = parseCliOptions(
      normalizeArgs([
        "--provider",
        "anthropic",
        "--proxy-speedup-endpoint",
        "https://cli-delta.example.com/v1",
      ]),
      cfg,
      env,
      NOOP_FORMATTER,
    )
    expect(cliForcesGeneric.provider).toBe("generic-endpoint")
    expect(cliForcesGeneric.endpoint).toBe("https://cli-delta.example.com/v1")
  })

  test("= syntax works directly and through normalizeArgs", () => {
    const rawArgs = [
      "--proxy-speedup-endpoint=https://eq.example.com/v1",
      "--proxy-speedup-key=sk-eq",
      "--proxy-speedup-surface=eq-surface",
      "--model=m1",
    ]
    const direct = parseCliOptions(rawArgs, NO_CFG, NO_ENV, NOOP_FORMATTER)
    expect(direct.provider).toBe("generic-endpoint")
    expect(direct.endpoint).toBe("https://eq.example.com/v1")
    expect(direct.apiKey).toBe("sk-eq")
    expect(direct.format).toBe("eq-surface")

    const normalized = parseCliOptions(normalizeArgs(rawArgs), NO_CFG, NO_ENV, NOOP_FORMATTER)
    expect(normalized.provider).toBe("generic-endpoint")
    expect(normalized.endpoint).toBe("https://eq.example.com/v1")
    expect(normalized.apiKey).toBe("sk-eq")
    expect(normalized.format).toBe("eq-surface")
    expect(normalized.model).toBe("m1")
  })

  test("positional prompt extraction skips proxy-speedup flag values", () => {
    const prompt = (raw: string[]) => extractPromptFromArgs(normalizeArgs(raw))

    expect(
      prompt([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-key",
        "sk-delta",
        "--proxy-speedup-surface",
        "openai-chat-delta",
      ]),
    ).toEqual({ kind: "none" })

    expect(
      prompt([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-key",
        "sk-delta",
        "--proxy-speedup-surface",
        "openai-chat-delta",
        "hello world",
      ]),
    ).toEqual({ kind: "literal", text: "hello world" })

    expect(
      prompt(["--proxy-speedup-endpoint=https://delta.example.com/v1", "hello from eq"]),
    ).toEqual({ kind: "literal", text: "hello from eq" })
  })

  test("whitespace-only env endpoint does not activate proxy speedup mode", () => {
    const opts = parseCliOptions(
      [],
      { provider: "anthropic", endpoint: "http://cfg/v1", format: "anthropic-messages" },
      { MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "  " },
      NOOP_FORMATTER,
    )
    expect(opts.provider).toBeUndefined()
    expect(opts.endpoint).toBe("http://cfg/v1")
    expect(opts.format).toBe("anthropic-messages")
    expect(opts.apiKey).toBeUndefined()
  })

  test("proxy speedup flags require valid operands and throw CliFlagError (M1)", () => {
    const parse = (raw: string[]) =>
      parseCliOptions(normalizeArgs(raw), NO_CFG, NO_ENV, NOOP_FORMATTER)

    for (const flag of ["--proxy-speedup-endpoint", "--proxy-speedup-surface"]) {
      for (const bad of [
        [flag],
        [flag, "   "],
        [`${flag}=`],
        [flag, "--debug"],
        [flag, "-m", "m1"],
      ]) {
        expect(() => parse(bad)).toThrow(CliFlagError)
        expect(() => parse(bad)).toThrow(`${flag} requires a value.`)
      }
      expect(() => parseCliOptions([`${flag}=`], NO_CFG, NO_ENV, NOOP_FORMATTER)).toThrow(
        CliFlagError,
      )
      expect(() => parseCliOptions([`${flag}=-bad`], NO_CFG, NO_ENV, NOOP_FORMATTER)).toThrow(
        CliFlagError,
      )
    }

    for (const bad of [
      ["--proxy-speedup-key"],
      ["--proxy-speedup-key", "   "],
      ["--proxy-speedup-key="],
      ["--proxy-speedup-key", "--debug"],
      ["--proxy-speedup-key", "--model", "m1"],
      ["--proxy-speedup-key", "-m", "m1"],
      ["--proxy-speedup-key", "--"],
    ]) {
      expect(() => parse(bad)).toThrow(CliFlagError)
      expect(() => parse(bad)).toThrow("--proxy-speedup-key requires a value.")
    }

    // Keys starting with a single dash work via `=` (both raw and normalized).
    const directDashKey = parseCliOptions(
      ["--proxy-speedup-endpoint=https://delta.example.com/v1", "--proxy-speedup-key=-dash-secret"],
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(directDashKey.apiKey).toBe("-dash-secret")
    expect(directDashKey.authType).toBe("bearer")

    const normDashKey = parse([
      "--proxy-speedup-endpoint=https://delta.example.com/v1",
      "--proxy-speedup-key=-dash-secret",
    ])
    expect(normDashKey.apiKey).toBe("-dash-secret")
    expect(normDashKey.authType).toBe("bearer")
  })

  test("prompt values, --, and --host-mode args are not parsed as proxy speedup flags (M1)", () => {
    const rawPrompt = parseCliOptions(
      ["--prompt", "--proxy-speedup-endpoint=http://evil"],
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(rawPrompt.provider).toBeUndefined()
    expect(rawPrompt.endpoint).toBeUndefined()

    const normPrompt = parseCliOptions(
      normalizeArgs(["--prompt", "--proxy-speedup-endpoint=http://evil"]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(normPrompt.provider).toBeUndefined()
    expect(normPrompt.endpoint).toBeUndefined()

    const eqPrompt = parseCliOptions(
      normalizeArgs(["--prompt=--proxy-speedup-endpoint=http://evil"]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(eqPrompt.provider).toBeUndefined()
    expect(eqPrompt.endpoint).toBeUndefined()

    const afterDoubleDash = parseCliOptions(
      ["--", "--proxy-speedup-endpoint", "http://evil"],
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(afterDoubleDash.provider).toBeUndefined()
    expect(afterDoubleDash.endpoint).toBeUndefined()

    const afterHostMode = parseCliOptions(
      ["--host-mode", "acp", "--proxy-speedup-endpoint"],
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(afterHostMode.hostModeId).toBe("acp")
    expect(afterHostMode.provider).toBeUndefined()
    expect(afterHostMode.endpoint).toBeUndefined()
  })

  test("userConfig.providerModel and userConfig.effortLevels do not leak in proxy speedup mode (M4)", () => {
    const cfg = {
      providerModel: "cfg-local-model",
      effortLevels: ["low", "medium"],
    }

    const isolated = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      cfg,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(isolated.providerModel).toBeUndefined()
    expect(isolated.effortLevels).toBeUndefined()

    const explicit = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--provider-model",
        "explicit-upstream",
        "--effort-levels",
        "low,high",
      ]),
      cfg,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(explicit.providerModel).toBe("explicit-upstream")
    expect(explicit.effortLevels).toEqual(["low", "high"])

    const fromEnv = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      cfg,
      {
        MINIMAL_AGENT_PROVIDER_MODEL: "env-upstream",
        MINIMAL_AGENT_EFFORT_LEVELS: "medium,xhigh",
      },
      NOOP_FORMATTER,
    )
    expect(fromEnv.providerModel).toBe("env-upstream")
    expect(fromEnv.effortLevels).toEqual(["medium", "xhigh"])
  })

  test("publishSessionEnv only publishes endpoint env vars for generic-endpoint (H2)", () => {
    const nonGenericEnv: NodeJS.ProcessEnv = {}
    publishSessionEnv(nonGenericEnv, {
      model: "claude-opus-4-6",
      providerId: "anthropic",
      endpoint: "https://delta.example.com/v1",
      format: "openai-chat-delta",
      authType: "bearer",
      apiKey: "sk-secret",
      authHeader: "X-Key",
      providerModel: "upstream-m",
      effortLevels: ["low", "high"],
      sessionId: "sid-1",
      pid: 123,
      version: "0.1.0",
    })
    expect(nonGenericEnv.MINIMAL_AGENT_PROVIDER).toBe("anthropic")
    expect(nonGenericEnv.MINIMAL_AGENT_ENDPOINT).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_FORMAT).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_AUTH_TYPE).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_API_KEY).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_AUTH_HEADER).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_PROVIDER_MODEL).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_EFFORT_LEVELS).toBeUndefined()

    const genericEnv: NodeJS.ProcessEnv = {}
    publishSessionEnv(genericEnv, {
      model: "claude-opus-4-6",
      providerId: "generic-endpoint",
      endpoint: "https://delta.example.com/v1",
      format: "openai-chat-delta",
      authType: "bearer",
      apiKey: "sk-secret",
      authHeader: "X-Key",
      providerModel: "upstream-m",
      effortLevels: ["low", "high"],
      sessionId: "sid-2",
      pid: 123,
      version: "0.1.0",
    })
    expect(genericEnv.MINIMAL_AGENT_PROVIDER).toBe("generic-endpoint")
    expect(genericEnv.MINIMAL_AGENT_ENDPOINT).toBe("https://delta.example.com/v1")
    expect(genericEnv.MINIMAL_AGENT_FORMAT).toBe("openai-chat-delta")
    expect(genericEnv.MINIMAL_AGENT_AUTH_TYPE).toBe("bearer")
    expect(genericEnv.MINIMAL_AGENT_API_KEY).toBe("sk-secret")
    expect(genericEnv.MINIMAL_AGENT_AUTH_HEADER).toBe("X-Key")
    expect(genericEnv.MINIMAL_AGENT_PROVIDER_MODEL).toBe("upstream-m")
    expect(genericEnv.MINIMAL_AGENT_EFFORT_LEVELS).toBe("low,high")

    const staleEnv: NodeJS.ProcessEnv = {
      MINIMAL_AGENT_API_KEY: "sk-stale",
      MINIMAL_AGENT_AUTH_HEADER: "X-Stale",
    }
    publishSessionEnv(staleEnv, {
      model: "deepseek-v4.1-flash-1214-uncensored",
      providerId: "generic-endpoint",
      endpoint: "https://delta.example.com",
      format: "openai-chat-delta",
      authType: "none",
      sessionId: "sid-3",
      pid: 123,
      version: "0.1.0",
    })
    expect(staleEnv.MINIMAL_AGENT_AUTH_TYPE).toBe("none")
    expect(staleEnv.MINIMAL_AGENT_API_KEY).toBeUndefined()
    expect(staleEnv.MINIMAL_AGENT_AUTH_HEADER).toBeUndefined()
  })
})
