/**
 * Test-only provider plugin for `e2e/refresh-at-exit.e2e.test.ts`. It ships
 * with the CLI test.
 *
 * The warm-up (`primeSessionInfo`) refreshes the token of the first stored
 * account, as the Antigravity plugin can do. The turn uses a different
 * account and does not wait for that refresh.
 *
 * Env:
 * - `REFRESH_END_URL`: the fake token server (h2c on localhost). With no URL,
 *   the warm-up starts no refresh.
 * - `REFRESH_END_SEEN`: a file that the server writes when it has the token
 *   request. The turn ends only after that.
 * - `REFRESH_END_TURN_DONE`: the turn writes the time of its end to this file.
 * - `REFRESH_END_FAIL=1`: the turn fails.
 *
 * @module e2e/fixtures/ma-llm-refresh-end-fixture-plugin
 */

import { existsSync, writeFileSync } from "node:fs"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"

/** The provider id. */
export const REFRESH_END_PROVIDER = "refresh-end-fixture"
/** The one model id of the provider. */
export const REFRESH_END_MODEL = "refresh-end-fixture-model"
/** The credential that the warm-up refreshes. */
export const REFRESH_END_WARMUP_CREDENTIAL = `${REFRESH_END_PROVIDER}-1`

const USAGE = { inputTokens: 1, outputTokens: 1 }

const EVENTS: CanonicalEvent[] = [
  {
    type: "message_start",
    messageId: "msg_1",
    modelId: REFRESH_END_MODEL,
    initialUsage: USAGE,
  },
  { type: "text_start", index: 0 },
  { type: "text_delta", index: 0, text: "Done." },
  { type: "text_stop", index: 0, finalText: "Done." },
  { type: "message_delta", stopReason: "end_turn", usage: USAGE },
  { type: "message_stop" },
]

const adapter: ProviderAdapterView = {
  id: REFRESH_END_PROVIDER,
  displayName: "Refresh End Fixture",
  surfaces: [REFRESH_END_PROVIDER],
  validate: () => ({ ok: true, errors: [] }),
  async *run(): AsyncIterable<CanonicalEvent> {
    const seen = process.env.REFRESH_END_SEEN
    while (process.env.REFRESH_END_URL && seen && !existsSync(seen)) await Bun.sleep(20)
    if (process.env.REFRESH_END_TURN_DONE) {
      writeFileSync(process.env.REFRESH_END_TURN_DONE, String(Date.now()))
    }
    if (process.env.REFRESH_END_FAIL === "1") throw new Error("refresh-end-fixture: turn failed")
    yield* EVENTS
  },
}

/** Register the model and the adapter. */
function register(ctx?: ProviderSetupContext): void {
  if (!ctx?.providers) return
  ctx.models.register({
    id: REFRESH_END_MODEL,
    providerId: REFRESH_END_PROVIDER,
    surfaceId: REFRESH_END_PROVIDER,
    displayName: "Refresh End Fixture",
    capabilities: defaultCapabilities(),
    pricing: {
      inputUSD: 0,
      outputUSD: 0,
      cacheWriteUSD: 0,
      cacheReadUSD: 0,
      webSearchPerCallUSD: 0,
    },
  })
  ctx.providers.register(adapter)
}

/** The login hooks. No test signs in with this provider. */
function notUsed(): never {
  throw new Error("refresh-end-fixture: no login")
}

/** The provider plugin that `provider.json` names. */
export const refreshEndFixtureProviderPlugin: ProviderPlugin = {
  id: REFRESH_END_PROVIDER,
  displayName: "Refresh End Fixture",
  shortCode: "re",
  register,
  async primeSessionInfo(ctx) {
    if (process.env.REFRESH_END_URL) await ctx.refreshStoredOAuth?.(REFRESH_END_WARMUP_CREDENTIAL)
  },
  oauthLogin: {
    serviceId: REFRESH_END_PROVIDER,
    displayName: "Refresh End Fixture Login",
    config: notUsed,
    buildCredential: notUsed,
    readAuth: (secrets) => ({ kind: "oauth", token: String(secrets.accessToken) }),
    async refreshCredential(secrets, ctx) {
      // The h2 pin selects the transport that a real https provider uses.
      const response = await (ctx.networkClient as NetworkClient).request({
        label: "refresh-end-fixture.refresh",
        method: "POST",
        url: `${process.env.REFRESH_END_URL}/token`,
        protocol: "h2",
        body: String(secrets.refreshToken),
      })
      return {
        credential: {
          serviceId: REFRESH_END_PROVIDER,
          displayName: "Refresh End Fixture Login",
          secrets: await response.json<Record<string, string>>(),
        },
        result: { accessToken: "", refreshToken: "", expiresAt: 0, scopes: [] },
      }
    },
  },
}
