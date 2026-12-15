/**
 * Test-only provider plugin for the headless sub-agent blocker e2e test
 * (`e2e/headless-subagent-blocker.e2e.test.ts`). It ships with the CLI test.
 *
 * Each round answers with text and calls no tool, so round 1 ends the turn
 * at once. The ma-sub-agents `turn.willStop` hook then holds the run while a
 * worker of the lead runs, and halts with the blocker body when the worker
 * posts it. The rounds after that are the proof.
 *
 * Each request appends one line to `SUBAGENT_TEST_LOG`: `key` when the
 * request holds the marker `NEED-KEY-7`, else `nokey`. The answer text is
 * `ROUND <n> <key|nokey>`.
 *
 * @module e2e/fixtures/ma-llm-subagent-blocker-fixture-plugin
 */

import { appendFileSync } from "node:fs"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"

/** The provider id. */
export const SUBAGENT_BLOCKER_FIXTURE_PROVIDER = "subagent-blocker-fixture"
/** The one model id of the provider. */
export const SUBAGENT_BLOCKER_FIXTURE_MODEL = "subagent-blocker-fixture-model"
/** The blocker body that the fake worker posts. */
export const BLOCKER_MARKER = "NEED-KEY-7"

const USAGE = { inputTokens: 1, outputTokens: 1 }
let round = 0

const adapter: ProviderAdapterView = {
  id: SUBAGENT_BLOCKER_FIXTURE_PROVIDER,
  displayName: "Sub-agent Blocker Fixture",
  surfaces: [SUBAGENT_BLOCKER_FIXTURE_PROVIDER],
  validate: () => ({ ok: true, errors: [] }),
  async *run(req: CanonicalRequest): AsyncIterable<CanonicalEvent> {
    round++
    const tag = JSON.stringify(req.messages).includes(BLOCKER_MARKER) ? "key" : "nokey"
    appendFileSync(process.env.SUBAGENT_TEST_LOG ?? "", `${tag}\n`)
    const text = `ROUND ${round} ${tag}`
    yield {
      type: "message_start",
      messageId: `msg_${round}`,
      modelId: SUBAGENT_BLOCKER_FIXTURE_MODEL,
      initialUsage: USAGE,
    }
    yield { type: "text_start", index: 0 }
    yield { type: "text_delta", index: 0, text }
    yield { type: "text_stop", index: 0, finalText: text }
    yield { type: "message_delta", stopReason: "end_turn", usage: USAGE }
    yield { type: "message_stop" }
  },
}

/** Register the model and the adapter. */
function register(ctx?: ProviderSetupContext): void {
  if (!ctx?.providers) return
  const caps = defaultCapabilities()
  ctx.models.register({
    id: SUBAGENT_BLOCKER_FIXTURE_MODEL,
    providerId: SUBAGENT_BLOCKER_FIXTURE_PROVIDER,
    surfaceId: SUBAGENT_BLOCKER_FIXTURE_PROVIDER,
    displayName: "Sub-agent Blocker Fixture",
    capabilities: { ...caps, tools: { ...caps.tools, userDefined: true } },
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

/** The provider plugin that `provider.json` names. */
export const subagentBlockerFixtureProviderPlugin: ProviderPlugin = {
  id: SUBAGENT_BLOCKER_FIXTURE_PROVIDER,
  displayName: "Sub-agent Blocker Fixture",
  shortCode: "sb",
  register,
}
