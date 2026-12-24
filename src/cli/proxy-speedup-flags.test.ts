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
import { SUBAGENT_INHERITANCE } from "./registry/subagent-inheritance.ts"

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
    const rest = [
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
    ]
    // No --provider, or --provider generic-endpoint: the generic-endpoint route.
    for (const providerArgs of [[], ["--provider", "generic-endpoint"]]) {
      const opts = parseCliOptions(
        normalizeArgs([...providerArgs, ...rest]),
        cfg,
        env,
        NOOP_FORMATTER,
      )
      expect(opts.provider).toBe("generic-endpoint")
      expect(opts.model).toBe("gpt-5")
      expect(opts.endpoint).toBe("https://delta.example.com/v1")
      expect(opts.format).toBe("openai-chat-delta")
      expect(opts.proxySpeedup).toBeUndefined()
    }

    // A native --provider stays. The endpoint goes only to `proxySpeedup`.
    const native = parseCliOptions(
      normalizeArgs(["--provider", "compute-cheap", ...rest]),
      cfg,
      env,
      NOOP_FORMATTER,
    )
    expect(native.provider).toBe("compute-cheap")
    expect(native.model).toBe("gpt-5")
    expect(native.proxySpeedup).toEqual({ endpoint: "https://delta.example.com/v1" })
    expect(native.endpoint).toBe("http://cli-endpoint/v1")
    expect(native.format).toBe("openai-chat")
  })

  test("a native --provider keeps its credential name and gets the proxy settings apart", () => {
    const opts = parseCliOptions(
      normalizeArgs([
        "--provider",
        "acme",
        "--model",
        "m1",
        "--credential-name",
        "me@example.com",
        "--proxy-speedup-endpoint",
        "https://delta.example.com",
        "--proxy-speedup-key",
        "sk-delta-secret",
        "--proxy-speedup-upstream",
        "https://up.example.com/v1",
      ]),
      NO_CFG,
      // The flag wins over the env endpoint.
      { MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "https://env-delta.example.com" },
      NOOP_FORMATTER,
    )
    expect(opts.provider).toBe("acme")
    expect(opts.cliCredentialName).toBe("me@example.com")
    expect(opts.proxySpeedup).toEqual({
      endpoint: "https://delta.example.com",
      key: "sk-delta-secret",
      upstream: "https://up.example.com/v1",
    })
    // Nothing goes to the generic-endpoint fields, so no env gets the key.
    expect(opts.proxyKey).toBeUndefined()
    expect(opts.proxyUpstream).toBeUndefined()
    expect(opts.endpoint).toBeUndefined()
    expect(opts.format).toBeUndefined()
    expect(opts.apiKey).toBeUndefined()

    const env: NodeJS.ProcessEnv = {}
    publishSessionEnv(env, {
      model: "m1",
      providerId: "acme",
      credentialName: "acme-1",
      endpoint: opts.endpoint,
      format: opts.format,
      proxyKey: opts.proxyKey,
      proxyUpstream: opts.proxyUpstream,
      sessionId: "sid-native",
      pid: 1,
      version: "0.1.0",
    })
    expect(JSON.stringify(env)).not.toContain("sk-delta-secret")
    expect(env.MINIMAL_AGENT_PROXY_KEY).toBeUndefined()
    expect(env.MINIMAL_AGENT_PROXY_UPSTREAM).toBeUndefined()
    expect(env.MINIMAL_AGENT_ENDPOINT).toBeUndefined()

    // A sub-agent gets this env and `--provider`, and no speedup flag: it
    // calls the provider directly. No speedup flag goes to the startup profile.
    const child = parseCliOptions(
      normalizeArgs(["--provider", "acme", "--model", "m1", "--credential-name", "acme-1"]),
      NO_CFG,
      env,
      NOOP_FORMATTER,
    )
    expect(child.provider).toBe("acme")
    expect(child.proxySpeedup).toBeUndefined()
    expect(child.proxyKey).toBeUndefined()
    for (const name of ["endpoint", "key", "upstream", "surface"]) {
      expect(SUBAGENT_INHERITANCE[`proxy-speedup-${name}`]?.label).toBe("no-inherit")
    }
  })

  test("the native form takes the upstream only from the flag, never from the env (F1)", () => {
    const env = { MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: "https://u:pw@env-up.example.com/v1" }
    const native = ["--provider", "acme", "--proxy-speedup-endpoint", "https://delta.example.com"]
    const parse = (raw: string[], e: Record<string, string> = env) =>
      parseCliOptions(normalizeArgs(raw), NO_CFG, e, NOOP_FORMATTER)

    const envOnly = parse(native)
    expect(envOnly.proxySpeedup).toEqual({ endpoint: "https://delta.example.com" })
    expect(envOnly.proxyUpstream).toBeUndefined()
    expect(envOnly.optionWarnings).toEqual([
      "MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM is ignored with a native --provider. " +
        "Use --proxy-speedup-upstream to set the upstream.",
    ])

    // The flag sets the upstream, so there is nothing to report.
    const withFlag = parse([...native, "--proxy-speedup-upstream", "https://up.example.com/v1"])
    expect(withFlag.proxySpeedup?.upstream).toBe("https://up.example.com/v1")
    expect(withFlag.optionWarnings).toEqual([])
    expect(parse(native, { MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: " " }).optionWarnings).toEqual([])

    // The generic form keeps the env variable, and a run with no proxy is silent.
    for (const providerArgs of [[], ["--provider", "generic-endpoint"]]) {
      const generic = parse([...providerArgs, ...native.slice(2)])
      expect(generic.proxyUpstream).toBe("https://u:pw@env-up.example.com/v1")
      expect(generic.optionWarnings).toEqual([])
    }
    expect(parse(["--provider", "acme"]).optionWarnings).toEqual([])
  })

  test("the native form reports each ignored API key source, without its value (F9)", () => {
    const native = ["--provider", "acme", "--proxy-speedup-endpoint", "https://delta.example.com"]
    const warnings = (
      raw: string[],
      env: Record<string, string> = {},
      cfg: { apiKey?: string } = NO_CFG,
    ) => parseCliOptions(normalizeArgs(raw), cfg, env, NOOP_FORMATTER).optionWarnings

    for (const key of [["--api-key", "sk-cli"], ["--api-key=sk-cli"]]) {
      expect(warnings([...native, ...key])).toEqual([
        "--api-key is ignored with a native --provider. The stored credential is used.",
      ])
    }
    const ignored = (raw: string[], env: Record<string, string> = {}) =>
      parseCliOptions(normalizeArgs(raw), NO_CFG, env, NOOP_FORMATTER).apiKeyIgnored
    expect(ignored([...native, "--api-key", "sk-cli"])).toBe(true)
    expect(ignored([...native, "--api-key=sk-cli"])).toBe(true)
    expect(ignored(native, { MINIMAL_AGENT_API_KEY: "sk-env" })).toBe(false)
    expect(ignored(["--provider", "acme", "--api-key", "sk-cli"])).toBe(false)
    expect(ignored([...native.slice(2), "--api-key", "sk-cli"])).toBe(false)
    const ENV = { MINIMAL_AGENT_API_KEY: "sk-env" }
    const CFG = { apiKey: "sk-cfg" }
    const line = (source: string) =>
      `${source} is ignored with a native --provider. The stored credential is used.`
    expect(warnings(native, ENV)).toEqual([line("MINIMAL_AGENT_API_KEY")])
    expect(warnings(native, {}, CFG)).toEqual([line("apiKey in the config file")])
    expect(warnings([...native, "--api-key", "sk-cli"], ENV, CFG)).toEqual([
      line("--api-key"),
      line("MINIMAL_AGENT_API_KEY"),
      line("apiKey in the config file"),
    ])
    expect(warnings(native, { MINIMAL_AGENT_API_KEY: " " }, { apiKey: "" })).toEqual([])
    // The generic form uses the key, and a run with no proxy is silent.
    expect(warnings([...native.slice(2), "--api-key", "sk-cli"], ENV, CFG)).toEqual([])
    expect(warnings(["--provider", "acme"], ENV, CFG)).toEqual([])
  })

  test("an --api-key after -- or --host-mode is not a flag of this run", () => {
    const native = ["--provider", "acme", "--proxy-speedup-endpoint", "https://delta.example.com"]
    for (const rest of [
      ["--", "--api-key", "sk-text"],
      ["--", "--api-key=sk-text"],
      ["--", "--host-mode", "acp", "--api-key", "sk-text"],
      ["--host-mode", "acp", "--api-key", "sk-text"],
      ["--host-mode", "acp", "--", "--api-key", "sk-text"],
    ]) {
      const opts = parseCliOptions([...native, ...rest], NO_CFG, NO_ENV, NOOP_FORMATTER)
      expect(opts.apiKeyIgnored).toBe(false)
      expect(opts.optionWarnings).toEqual([])
    }
  })

  test("proxyFlagForm names the form that the endpoint flag selected (F8)", () => {
    const form = (raw: string[], env: Record<string, string> = {}) =>
      parseCliOptions(normalizeArgs(raw), NO_CFG, env, NOOP_FORMATTER).proxyFlagForm
    const endpoint = ["--proxy-speedup-endpoint", "https://delta.example.com"]
    expect(form(["--provider", "acme", ...endpoint])).toBe("native")
    expect(form(endpoint)).toBe("generic")
    // An endpoint from the env is there again at the next run.
    expect(form([], { MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "https://d.example.com" })).toBe(
      undefined,
    )
    expect(form(["--provider", "acme"])).toBeUndefined()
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

  test("the proxy key and the provider key stay apart (H1)", () => {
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

    // The CLI flags win for the provider credential. The proxy key goes only
    // to `proxyKey` (the `X-Delta-Proxy-Key` header).
    const withBoth = parseCliOptions(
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
    expect(withBoth.proxyKey).toBe("sk-delta-secret")
    expect(withBoth.apiKey).toBe("sk-cli-generic")
    expect(withBoth.authType).toBe("custom-header")
    expect(withBoth.authHeader).toBe("X-Cli-Key")

    // No proxy key: the provider credential still comes from the normal sources.
    const withoutSpeedupKey = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      { apiKey: "sk-cfg-generic", authType: "api-key", authHeader: "X-Cfg-Key" },
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(withoutSpeedupKey.proxyKey).toBeUndefined()
    expect(withoutSpeedupKey.apiKey).toBe("sk-cfg-generic")
    expect(withoutSpeedupKey.authType).toBe("api-key")
    expect(withoutSpeedupKey.authHeader).toBe("X-Cfg-Key")

    // Only a proxy key: no provider credential, and the proxy key never
    // becomes the provider key.
    const onlyProxyKey = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-key",
        "sk-delta-secret",
      ]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(onlyProxyKey.proxyKey).toBe("sk-delta-secret")
    expect(onlyProxyKey.apiKey).toBeUndefined()
    expect(onlyProxyKey.authType).toBeUndefined()
    expect(onlyProxyKey.authHeader).toBeUndefined()

    // The provider key never becomes the proxy key.
    const onlyProviderKey = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--api-key",
        "sk-provider",
      ]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(onlyProviderKey.apiKey).toBe("sk-provider")
    expect(onlyProviderKey.proxyKey).toBeUndefined()
  })

  test("--proxy-speedup-upstream and its env var set the upstream URL", () => {
    const fromFlag = parseCliOptions(
      normalizeArgs([
        "--proxy-speedup-endpoint",
        "https://delta.example.com/v1",
        "--proxy-speedup-upstream",
        "https://api.example.com/v1",
      ]),
      NO_CFG,
      { MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: "https://env-up.example.com/v1" },
      NOOP_FORMATTER,
    )
    expect(fromFlag.proxyUpstream).toBe("https://api.example.com/v1")

    const fromEnv = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      NO_CFG,
      { MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: " https://env-up.example.com/v1 " },
      NOOP_FORMATTER,
    )
    expect(fromEnv.proxyUpstream).toBe("https://env-up.example.com/v1")

    const absent = parseCliOptions(
      normalizeArgs(["--proxy-speedup-endpoint", "https://delta.example.com/v1"]),
      NO_CFG,
      NO_ENV,
      NOOP_FORMATTER,
    )
    expect(absent.proxyUpstream).toBeUndefined()

    // Not in proxy-speedup mode: the proxy values are not set.
    const inactive = parseCliOptions(
      normalizeArgs(["--provider", "anthropic", "--model", "claude-opus-4-6"]),
      NO_CFG,
      {
        MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT: "https://env-delta.example.com/v1",
        MINIMAL_AGENT_PROXY_SPEEDUP_KEY: "sk-env-delta",
        MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: "https://env-up.example.com/v1",
      },
      NOOP_FORMATTER,
    )
    expect(inactive.proxyKey).toBeUndefined()
    expect(inactive.proxyUpstream).toBeUndefined()
  })

  test("a generic-endpoint sub-agent keeps the inherited proxy key and upstream", () => {
    // A worker gets `--provider generic-endpoint` and the internal env that
    // the lead published. It has no proxy-speedup flag.
    const inheritedEnv = {
      MINIMAL_AGENT_PROXY_KEY: "delta-secret",
      MINIMAL_AGENT_PROXY_UPSTREAM: "https://up.example.com/v1",
      MINIMAL_AGENT_API_KEY: "sk-provider",
      MINIMAL_AGENT_ENDPOINT: "https://delta.example.com/v1",
      MINIMAL_AGENT_FORMAT: "openai-chat-delta",
    }
    const child = parseCliOptions(
      normalizeArgs(["--provider", "generic-endpoint", "--model", "m1"]),
      NO_CFG,
      inheritedEnv,
      NOOP_FORMATTER,
    )
    expect(child.proxyKey).toBe("delta-secret")
    expect(child.proxyUpstream).toBe("https://up.example.com/v1")
    expect(child.apiKey).toBe("sk-provider")

    const childEnv: NodeJS.ProcessEnv = { ...inheritedEnv }
    publishSessionEnv(childEnv, {
      model: "m1",
      providerId: "generic-endpoint",
      endpoint: child.endpoint,
      format: child.format,
      authType: child.authType,
      apiKey: child.apiKey,
      authHeader: child.authHeader,
      proxyKey: child.proxyKey,
      proxyUpstream: child.proxyUpstream,
      sessionId: "sid-child",
      pid: 123,
      version: "0.1.0",
    })
    expect(childEnv.MINIMAL_AGENT_PROXY_KEY).toBe("delta-secret")
    expect(childEnv.MINIMAL_AGENT_PROXY_UPSTREAM).toBe("https://up.example.com/v1")

    // A worker with no --model gets no --provider flag, only the provider env.
    const envOnly = parseCliOptions(
      normalizeArgs([]),
      NO_CFG,
      { ...inheritedEnv, MINIMAL_AGENT_PROVIDER: "generic-endpoint" },
      NOOP_FORMATTER,
    )
    expect(envOnly.proxyKey).toBe("delta-secret")
    expect(envOnly.proxyUpstream).toBe("https://up.example.com/v1")
  })

  test("a sub-agent on another provider does not read the inherited proxy key", () => {
    const other = parseCliOptions(
      normalizeArgs(["--provider", "anthropic", "--model", "claude-opus-4-6"]),
      NO_CFG,
      {
        MINIMAL_AGENT_PROXY_KEY: "delta-secret",
        MINIMAL_AGENT_PROXY_UPSTREAM: "https://up.example.com/v1",
      },
      NOOP_FORMATTER,
    )
    expect(other.proxyKey).toBeUndefined()
    expect(other.proxyUpstream).toBeUndefined()

    // The scrub list blanks the provider env to "": no generic-endpoint run.
    const blanked = parseCliOptions(
      normalizeArgs([]),
      NO_CFG,
      { MINIMAL_AGENT_PROVIDER: "", MINIMAL_AGENT_PROXY_KEY: "delta-secret" },
      NOOP_FORMATTER,
    )
    expect(blanked.proxyKey).toBeUndefined()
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
    expect(fromEnv.proxyKey).toBe("sk-env-delta")
    // The provider credential uses the normal generic-endpoint sources.
    expect(fromEnv.authType).toBe("api-key")
    expect(fromEnv.apiKey).toBe("sk-generic")
    expect(fromEnv.authHeader).toBe("X-Generic")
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
    expect(cleanOptOut.proxySpeedup).toBeUndefined()
    expect(optOut.proxySpeedup).toBeUndefined()
    expect(fromEnv.proxySpeedup).toBeUndefined()

    // The endpoint flag with --provider: the provider stays, the proxy is on,
    // and the other proxy values can come from the env.
    const cliKeepsNative = parseCliOptions(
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
    expect(cliKeepsNative.provider).toBe("anthropic")
    expect(cliKeepsNative.proxySpeedup).toEqual({
      endpoint: "https://cli-delta.example.com/v1",
      key: "sk-env-delta",
      surface: "env-delta-surface",
    })
    expect(cliKeepsNative.endpoint).toBe("http://env-generic/v1")
  })

  test("= syntax works directly and through normalizeArgs", () => {
    const rawArgs = [
      "--proxy-speedup-endpoint=https://eq.example.com/v1",
      "--proxy-speedup-key=sk-eq",
      "--proxy-speedup-surface=eq-surface",
      "--proxy-speedup-upstream=https://up.example.com/v1",
      "--model=m1",
    ]
    const direct = parseCliOptions(rawArgs, NO_CFG, NO_ENV, NOOP_FORMATTER)
    expect(direct.provider).toBe("generic-endpoint")
    expect(direct.endpoint).toBe("https://eq.example.com/v1")
    expect(direct.proxyKey).toBe("sk-eq")
    expect(direct.apiKey).toBeUndefined()
    expect(direct.proxyUpstream).toBe("https://up.example.com/v1")
    expect(direct.format).toBe("eq-surface")

    const normalized = parseCliOptions(normalizeArgs(rawArgs), NO_CFG, NO_ENV, NOOP_FORMATTER)
    expect(normalized.provider).toBe("generic-endpoint")
    expect(normalized.endpoint).toBe("https://eq.example.com/v1")
    expect(normalized.proxyKey).toBe("sk-eq")
    expect(normalized.apiKey).toBeUndefined()
    expect(normalized.proxyUpstream).toBe("https://up.example.com/v1")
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
        "--proxy-speedup-upstream",
        "https://up.example.com/v1",
        "hello world",
      ]),
    ).toEqual({ kind: "literal", text: "hello world" })

    expect(prompt(["--proxy-speedup-upstream", "https://up.example.com/v1"])).toEqual({
      kind: "none",
    })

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

    for (const flag of [
      "--proxy-speedup-endpoint",
      "--proxy-speedup-surface",
      "--proxy-speedup-upstream",
    ]) {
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
    expect(directDashKey.proxyKey).toBe("-dash-secret")
    expect(directDashKey.apiKey).toBeUndefined()

    const normDashKey = parse([
      "--proxy-speedup-endpoint=https://delta.example.com/v1",
      "--proxy-speedup-key=-dash-secret",
    ])
    expect(normDashKey.proxyKey).toBe("-dash-secret")
    expect(normDashKey.apiKey).toBeUndefined()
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
      contextWindow: 794_624,
      maxOutputTokens: 32_768,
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
    expect(nonGenericEnv.MINIMAL_AGENT_CONTEXT_WINDOW).toBeUndefined()
    expect(nonGenericEnv.MINIMAL_AGENT_MAX_OUTPUT_TOKENS).toBeUndefined()

    const genericEnv: NodeJS.ProcessEnv = {}
    publishSessionEnv(genericEnv, {
      model: "claude-opus-4-6",
      providerId: "generic-endpoint",
      endpoint: "https://delta.example.com/v1",
      format: "openai-chat-delta",
      authType: "bearer",
      apiKey: "sk-secret",
      authHeader: "X-Key",
      proxyKey: "delta-secret",
      proxyUpstream: "https://up.example.com/v1",
      providerModel: "upstream-m",
      effortLevels: ["low", "high"],
      contextWindow: 794_624,
      maxOutputTokens: 32_768,
      sessionId: "sid-2",
      pid: 123,
      version: "0.1.0",
    })
    expect(genericEnv.MINIMAL_AGENT_PROXY_KEY).toBe("delta-secret")
    expect(genericEnv.MINIMAL_AGENT_PROXY_UPSTREAM).toBe("https://up.example.com/v1")
    expect(genericEnv.MINIMAL_AGENT_PROVIDER).toBe("generic-endpoint")
    expect(genericEnv.MINIMAL_AGENT_ENDPOINT).toBe("https://delta.example.com/v1")
    expect(genericEnv.MINIMAL_AGENT_FORMAT).toBe("openai-chat-delta")
    expect(genericEnv.MINIMAL_AGENT_AUTH_TYPE).toBe("bearer")
    expect(genericEnv.MINIMAL_AGENT_API_KEY).toBe("sk-secret")
    expect(genericEnv.MINIMAL_AGENT_AUTH_HEADER).toBe("X-Key")
    expect(genericEnv.MINIMAL_AGENT_PROVIDER_MODEL).toBe("upstream-m")
    expect(genericEnv.MINIMAL_AGENT_EFFORT_LEVELS).toBe("low,high")
    expect(genericEnv.MINIMAL_AGENT_CONTEXT_WINDOW).toBe("794624")
    expect(genericEnv.MINIMAL_AGENT_MAX_OUTPUT_TOKENS).toBe("32768")

    const staleEnv: NodeJS.ProcessEnv = {
      MINIMAL_AGENT_API_KEY: "sk-stale",
      MINIMAL_AGENT_AUTH_HEADER: "X-Stale",
      MINIMAL_AGENT_PROXY_KEY: "stale-proxy",
      MINIMAL_AGENT_PROXY_UPSTREAM: "https://stale.example.com",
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
    expect(staleEnv.MINIMAL_AGENT_PROXY_KEY).toBeUndefined()
    expect(staleEnv.MINIMAL_AGENT_PROXY_UPSTREAM).toBeUndefined()
  })
})
