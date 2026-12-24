/**
 * Provider boot of a native provider behind the delta proxy
 * (`--provider <id> --proxy-speedup-endpoint <url>`): the stored credential
 * is resolved, the native model stays, and an incompatible model or a bad
 * proxy setting stops the start.
 *
 * @module startup/provider-boot.proxy-speedup.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

import {
  defaultAuthStore,
  resetDefaultAuthStoreForTests,
} from "@minimal-agent/core/host/auth-store"
import {
  clearModelRegistry,
  clearProviderRegistry,
  findModelForProvider,
  registerModel,
} from "@minimal-agent/core/host/model-registry"
import { clearProviderPlugins } from "@minimal-agent/core/host/provider-plugin"
import {
  DELTA_COMPATIBLE_SURFACE_ID,
  DELTA_SURFACE_ID,
  type ProxySpeedupConfig,
} from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { registerTestProvider } from "@minimal-agent/core/testing/provider-fixture"

import { resolveStartupProviderState } from "./provider-boot.ts"
import { formatProviderStartupError, ProviderStartupError } from "./provider-startup-error.ts"
import { validateStartupEffort } from "./startup-rows.ts"

const TMP_ROOT = join(import.meta.dir, "..", "..", "tmp")
const PROXY: ProxySpeedupConfig = { endpoint: "https://delta.example.com", key: "sk-delta-secret" }
const ENV_KEYS = [
  "MINIMAL_AGENT_AUTH_FILE",
  "MINIMAL_AGENT_TEST_AUTH",
  "MINIMAL_AGENT_ENDPOINT",
  "MINIMAL_AGENT_FORMAT",
  "MINIMAL_AGENT_PROXY_KEY",
  "MINIMAL_AGENT_PROXY_UPSTREAM",
] as const

let dir = ""
let saved: Array<readonly [string, string | undefined]> = []

function clearRegistries(): void {
  clearProviderPlugins()
  clearModelRegistry()
  clearProviderRegistry()
}

beforeEach(() => {
  saved = ENV_KEYS.map((k) => [k, process.env[k]] as const)
  for (const k of ENV_KEYS) delete process.env[k]
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(join(TMP_ROOT, "boot-proxy-"))
  process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "auth.jsonc")
  resetDefaultAuthStoreForTests()
  clearRegistries()
  const { models } = registerTestProvider({
    id: "beta",
    displayName: "Beta",
    models: [
      {
        id: "beta-chat",
        capabilities: { effort: { levels: ["low", "high", "max"], default: "high" } },
      },
      { id: "beta-messages" },
      { id: "beta-responses" },
    ],
    apiKeyAuth: {
      serviceId: "beta-key",
      displayName: "Beta Key",
      buildCredential: (apiKey) => ({
        serviceId: "beta-key",
        displayName: "Beta Key",
        secrets: { apiKey },
      }),
      readApiKey: (s) => (typeof s.apiKey === "string" ? s.apiKey : null),
    },
  })
  const surfaces = [DELTA_COMPATIBLE_SURFACE_ID, "anthropic-messages", "openai-responses"]
  for (const [i, surfaceId] of surfaces.entries()) {
    const entry = models[i]
    if (entry) registerModel({ ...entry, surfaceId })
  }
  const store = defaultAuthStore()
  store.set("beta-key", "beta-key-1", { apiKey: "k1", email: "default@example.com" })
  store.set("beta-key", "beta-key-2", { apiKey: "k2", email: "me@example.com" })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  resetDefaultAuthStoreForTests()
  clearRegistries()
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function boot(
  proxySpeedup: ProxySpeedupConfig,
  over: { model?: string; cliCredentialName?: string } = {},
) {
  return resolveStartupProviderState({
    opts: { model: "beta-chat", provider: "beta", proxySpeedup, ...over },
    userConfig: {},
    env: {},
  })
}

describe("native provider with proxySpeedup", () => {
  for (const ref of ["me@example.com", "beta-key-2"]) {
    it(`resolves the stored credential for --credential-name ${ref}`, async () => {
      const state = await boot(PROXY, { cliCredentialName: ref })
      expect(state.selectedProviderId).toBe("beta")
      expect(state.credentialName).toBe("beta-key-2")
      expect(state.auth).toEqual({ type: "api-key", token: "k2" })
      // The generic-endpoint env stays empty: no proxy key for child processes.
      for (const key of ENV_KEYS.slice(2)) expect(process.env[key]).toBeUndefined()
    })
  }

  it("--api-key has no effect on a native provider, with or without the proxy (F9)", async () => {
    for (const proxySpeedup of [undefined, PROXY]) {
      const state = await resolveStartupProviderState({
        opts: { model: "beta-chat", provider: "beta", apiKey: "sk-cli", proxySpeedup },
        userConfig: {},
        env: {},
      })
      expect(state.auth).toEqual({ type: "api-key", token: "k1" })
    }
  })

  it("with no stored credential, tells how to use --api-key with the proxy", async () => {
    process.env.MINIMAL_AGENT_AUTH_FILE = join(dir, "empty.jsonc")
    resetDefaultAuthStoreForTests()
    const text = async (opts: { proxySpeedup?: ProxySpeedupConfig; apiKeyIgnored?: boolean }) => {
      const error = await resolveStartupProviderState({
        opts: { model: "beta-chat", provider: "beta", apiKey: "sk-cli-secret", ...opts },
        userConfig: {},
        env: {},
      }).then(
        () => undefined,
        (e: unknown) => e,
      )
      if (!(error instanceof ProviderStartupError)) throw new Error("expected a startup error")
      return formatProviderStartupError(error)
    }
    const shown = await text({ proxySpeedup: PROXY, apiKeyIgnored: true })
    expect(shown).toBe(
      'fatal: no usable credentials for provider "beta" (model "beta-chat")\n' +
        "  Sign in: minimal-agent provider beta login\n" +
        "  To use --api-key with the delta proxy, remove --provider.",
    )
    // Only with the endpoint and the --api-key flag together.
    for (const opts of [
      {},
      { proxySpeedup: PROXY },
      { proxySpeedup: PROXY, apiKeyIgnored: false },
    ]) {
      expect(await text(opts)).not.toContain("--api-key")
    }
  })

  it("keeps the effort levels of the native model", async () => {
    await boot(PROXY)
    expect(findModelForProvider("beta-chat", "beta")?.capabilities.effort.levels).toContain("max")
    expect(() => validateStartupEffort(false, "beta-chat", "max", "beta")).not.toThrow()
  })

  it("keeps the credential of a resumed session of the same provider", async () => {
    const state = await resolveStartupProviderState({
      opts: { model: "beta-chat", provider: "beta", proxySpeedup: PROXY },
      userConfig: {},
      env: {},
      resumeCredentialName: "beta-key-2",
      resumeProviderId: "beta",
    })
    expect(state.credentialName).toBe("beta-key-2")
    expect(state.auth).toEqual({ type: "api-key", token: "k2" })
  })

  for (const [model, surface] of [
    ["beta-messages", "anthropic-messages"],
    ["beta-responses", "openai-responses"],
  ] as const) {
    it(`rejects a model with surface ${surface}`, async () => {
      const error = await boot(PROXY, { model }).then(
        () => undefined,
        (e: unknown) => e as Error,
      )
      expect(error?.message).toContain(
        `--proxy-speedup-endpoint cannot be used with beta/${model}: the model uses surface "${surface}"`,
      )
      expect(error?.message).toContain(DELTA_COMPATIBLE_SURFACE_ID)
      expect(error?.message).not.toContain("sk-delta-secret")
    })
  }

  it("rejects a custom surface, and accepts the delta surface by name", async () => {
    await expect(boot({ ...PROXY, surface: "custom-delta" })).rejects.toThrow(
      '--proxy-speedup-surface "custom-delta" works only with generic-endpoint',
    )
    expect((await boot({ ...PROXY, surface: DELTA_SURFACE_ID })).selectedProviderId).toBe("beta")
  })

  it("rejects an endpoint that is not an http(s) URL", async () => {
    await expect(boot({ endpoint: "delta.example.com" })).rejects.toThrow("invalid endpoint URL")
    await expect(boot({ endpoint: "ftp://delta.example.com" })).rejects.toThrow("http:// or https")
  })

  it("rejects plain http to a remote proxy, and accepts it on a loopback host", async () => {
    const error = await boot({ endpoint: "http://delta.example.com/?key=url-secret" }).then(
      () => undefined,
      (e: unknown) => e as Error,
    )
    expect(error?.message).toContain("must use https")
    expect(error?.message).not.toContain("url-secret")
    for (const endpoint of [
      "http://localhost:8080",
      "http://127.0.0.1:8080",
      "http://[::1]:8080",
    ]) {
      expect((await boot({ endpoint })).selectedProviderId).toBe("beta")
    }
  })
})
