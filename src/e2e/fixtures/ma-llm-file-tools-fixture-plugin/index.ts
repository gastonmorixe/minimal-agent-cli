/**
 * Test-only provider plugin for the Read record e2e test
 * (`e2e/file-tracking-wiring.e2e.test.ts`). It ships with the CLI test.
 *
 * `FILE_TOOLS_SCRIPT` is a JSON list of `[tool name, input]`. Request N asks
 * for call N. After the last call, the answer is the text "DONE".
 *
 * Each request appends one JSON line to `FILE_TOOLS_LOG`: the last message (the
 * result of the call before) and the text of each file in `FILE_TOOLS_DIR`.
 *
 * `FILE_TOOLS_BREAK` names a file. The first request replaces it with a folder,
 * so each later save to it fails, also for the root user.
 *
 * @module e2e/fixtures/ma-llm-file-tools-fixture-plugin
 */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import type { CanonicalEvent } from "@minimal-agent/core/plugin-api/llm/canonical-events"
import type { CanonicalRequest } from "@minimal-agent/core/plugin-api/llm/canonical-request"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type {
  ProviderAdapterView,
  ProviderPlugin,
  ProviderSetupContext,
} from "@minimal-agent/core/plugin-api/llm/provider-plugin"

/** The provider id. */
export const FILE_TOOLS_FIXTURE_PROVIDER = "file-tools-fixture"
/** The one model id of the provider. */
export const FILE_TOOLS_FIXTURE_MODEL = "file-tools-fixture-model"

const USAGE = { inputTokens: 1, outputTokens: 1 }

/** Requests so far in this process. */
let requests = 0

function noteRequest(req: CanonicalRequest): void {
  const dir = process.env.FILE_TOOLS_DIR ?? ""
  const files = Object.fromEntries(
    readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
  )
  const line = JSON.stringify({ last: req.messages.at(-1), files })
  appendFileSync(process.env.FILE_TOOLS_LOG ?? "", `${line}\n`)
}

const adapter: ProviderAdapterView = {
  id: FILE_TOOLS_FIXTURE_PROVIDER,
  displayName: "File Tools Fixture",
  surfaces: [FILE_TOOLS_FIXTURE_PROVIDER],
  validate: () => ({ ok: true, errors: [] }),
  async *run(req: CanonicalRequest): AsyncIterable<CanonicalEvent> {
    noteRequest(req)
    const script = JSON.parse(process.env.FILE_TOOLS_SCRIPT ?? "[]") as Array<[string, object]>
    const round = requests++
    const broken = process.env.FILE_TOOLS_BREAK
    if (round === 0 && broken) {
      rmSync(broken)
      mkdirSync(broken)
    }
    yield {
      type: "message_start",
      messageId: `msg_${round}`,
      modelId: FILE_TOOLS_FIXTURE_MODEL,
      initialUsage: USAGE,
    }
    const call = script[round]
    if (call) {
      const [name, input] = call
      yield { type: "tool_use_start", index: 0, id: `toolu_file_${round}`, name }
      yield { type: "tool_use_input_delta", index: 0, partialJson: JSON.stringify(input) }
      yield { type: "tool_use_stop", index: 0, input }
    } else {
      yield { type: "text_start", index: 0 }
      yield { type: "text_delta", index: 0, text: "DONE" }
      yield { type: "text_stop", index: 0, finalText: "DONE" }
    }
    yield { type: "message_delta", stopReason: call ? "tool_use" : "end_turn", usage: USAGE }
    yield { type: "message_stop" }
  },
}

/** Register the model and the adapter. */
function register(ctx?: ProviderSetupContext): void {
  if (!ctx?.providers) return
  const caps = defaultCapabilities()
  ctx.models.register({
    id: FILE_TOOLS_FIXTURE_MODEL,
    providerId: FILE_TOOLS_FIXTURE_PROVIDER,
    surfaceId: FILE_TOOLS_FIXTURE_PROVIDER,
    displayName: "File Tools Fixture",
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
export const fileToolsFixtureProviderPlugin: ProviderPlugin = {
  id: FILE_TOOLS_FIXTURE_PROVIDER,
  displayName: "File Tools Fixture",
  shortCode: "ft",
  register,
}
