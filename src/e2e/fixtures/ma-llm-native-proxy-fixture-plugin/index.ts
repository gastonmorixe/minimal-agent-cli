/**
 * Test-only provider plugin for the native proxy speedup e2e test
 * (`e2e/native-proxy-speedup.e2e.test.ts`). It ships with the CLI test.
 *
 * The adapter does what a real Chat Completions adapter does: it POSTs a
 * streaming body with its own URL, credential and identity header through
 * `ctx.networkClient`, and reads the SSE reply. It knows nothing about the
 * delta proxy. The URL is under the reserved `.invalid` TLD, so a request
 * that does not go through the proxy cannot reach a host.
 *
 * @module e2e/fixtures/ma-llm-native-proxy-fixture-plugin
 */

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import { ProviderError } from "@minimal-agent/core/plugin-api/llm/errors"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"
import type { NetworkClient } from "@minimal-agent/core/plugin-api/net/types"
import { parseSse } from "@minimal-agent/core/plugin-api/utils/sse-parser"

/** The provider id. It is also the credential service in the auth store. */
export const NATIVE_PROXY_PROVIDER = "native-proxy-fixture"
/** The model that the delta proxy supports. */
export const NATIVE_PROXY_CHAT_MODEL = "native-chat-model"
/** A model with a different wire surface. */
export const NATIVE_PROXY_OTHER_MODEL = "native-messages-model"
/** The request URL of the provider. */
export const NATIVE_PROXY_UPSTREAM = "https://native-upstream.invalid/v1/chat/completions"

const USAGE = { inputTokens: 1, outputTokens: 1 }

interface ChatFrame {
  choices?: Array<{ delta?: { content?: string } }>
}

const adapter: ProviderAdapterView = {
  id: NATIVE_PROXY_PROVIDER,
  displayName: "Native Proxy Fixture",
  surfaces: ["openai-chat-completions", "anthropic-messages"],
  validate: () => ({ ok: true, errors: [] }),
  async *run(req: CanonicalRequest, _model, ctx): AsyncIterable<CanonicalEvent> {
    const net = ctx.networkClient as NetworkClient
    const key = ctx.auth.kind === "api-key" ? ctx.auth.key : `<${ctx.auth.kind}>`
    const res = await net.request({
      label: `${NATIVE_PROXY_PROVIDER}.chat`,
      method: "POST",
      url: NATIVE_PROXY_UPSTREAM,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "x-native-identity": "fixture",
      },
      body: JSON.stringify({ model: req.modelId, stream: true, messages: req.messages }),
      ...(req.signal ? { signal: req.signal } : {}),
    })
    if (!res.ok) {
      const text = await res.text()
      throw new ProviderError(`HTTP ${res.status}: ${text}`, NATIVE_PROXY_PROVIDER, {
        status: res.status,
      })
    }
    yield {
      type: "message_start",
      messageId: "msg_1",
      modelId: req.modelId,
      initialUsage: USAGE,
    }
    yield { type: "text_start", index: 0 }
    let text = ""
    for await (const frame of parseSse(res.body)) {
      const part = (frame as ChatFrame).choices?.[0]?.delta?.content
      if (!part) continue
      text += part
      yield { type: "text_delta", index: 0, text: part }
    }
    yield { type: "text_stop", index: 0, finalText: text }
    yield { type: "message_delta", stopReason: "end_turn", usage: USAGE }
    yield { type: "message_stop" }
  },
}

/** Register the two models and the adapter. */
function register(ctx?: ProviderSetupContext): void {
  if (!ctx?.providers) return
  const caps = defaultCapabilities()
  for (const [id, surfaceId] of [
    [NATIVE_PROXY_CHAT_MODEL, "openai-chat-completions"],
    [NATIVE_PROXY_OTHER_MODEL, "anthropic-messages"],
  ] as const) {
    ctx.models.register({
      id,
      providerId: NATIVE_PROXY_PROVIDER,
      surfaceId,
      displayName: id,
      capabilities: { ...caps, tools: { ...caps.tools, userDefined: true } },
      pricing: {
        inputUSD: 0,
        outputUSD: 0,
        cacheWriteUSD: 0,
        cacheReadUSD: 0,
        webSearchPerCallUSD: 0,
      },
    })
  }
  ctx.providers.register(adapter)
}

/** The provider plugin that `provider.json` names. */
export const nativeProxyFixtureProviderPlugin: ProviderPlugin = {
  id: NATIVE_PROXY_PROVIDER,
  displayName: "Native Proxy Fixture",
  shortCode: "np",
  register,
  apiKeyAuth: {
    serviceId: NATIVE_PROXY_PROVIDER,
    displayName: "Native Proxy Fixture Key",
    buildCredential: (apiKey: string) => ({
      serviceId: NATIVE_PROXY_PROVIDER,
      displayName: "Native Proxy Fixture Key",
      secrets: { tokenType: "api-key", apiKey },
    }),
    readApiKey: (secrets) => (typeof secrets.apiKey === "string" ? secrets.apiKey : null),
  },
}
