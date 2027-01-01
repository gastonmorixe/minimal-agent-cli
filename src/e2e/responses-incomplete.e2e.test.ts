/**
 * From the raw `response.incomplete` frame of a Responses server to the exit
 * code of the real CLI process, for each of the five plugins that have a
 * Responses parser.
 *
 * The plugins have fixed https URLs. A preload in the child
 * (`fixtures/fetch-to-local.preload.ts`) sends each request to the fake server
 * of this test. All keys are synthetic, and the auth file is in a temp home.
 *
 * @module e2e/responses-incomplete.e2e.test
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const PRELOAD = join(import.meta.dir, "fixtures", "fetch-to-local.preload.ts")

/** Provider, a model of its Responses surface, its key service, and the request that it sends. */
const PROVIDERS = [
  ["openai", "gpt-6-luna", "openai-api-key", "/api.openai.com/v1/responses"],
  ["grok", "grok-4.7", "grok-api-key", "/api.x.ai/v1/responses"],
  ["meta", "muse-spark-1.3", "meta-api-key", "/api.meta.ai/v1/responses"],
  [
    "opencode-go",
    "gpt-6-luna",
    "opencode-api-key",
    "/opencode.ai/inference/go/openai/v1/responses",
  ],
  ["opencode-zen", "gpt-6-luna", "opencode-api-key", "/opencode.ai/inference/openai/v1/responses"],
] as const
const HAVE_PLUGINS = PROVIDERS.every(([id]) => siblingPluginPresent(`ma-llm-${id}-plugin`))

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-responses-end-home-" })
const AUTH_FILE = join(ISO.agentHome, "auth.jsonc")
mkdirSync(ISO.agentHome, { recursive: true })
const store = new AuthStore({ path: AUTH_FILE })
for (const service of new Set(PROVIDERS.map((p) => p[2]))) {
  store.set(service, `${service}-1`, { tokenType: "api-key", apiKey: "synthetic-key" })
}

/** `incomplete_details` of the next replies. */
let details: unknown
/** The path of each Responses request. */
let seen: string[] = []

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url)
    if (req.method !== "POST" || !pathname.endsWith("/responses")) {
      return Response.json({ object: "list", data: [] })
    }
    await req.text()
    seen.push(pathname)
    const at = { item_id: "msg_1", output_index: 0, content_index: 0 }
    const item = { id: "msg_1", type: "message", role: "assistant" }
    const text = "the answer"
    const part = { type: "output_text", text, annotations: [] }
    const frames: Array<{ type: string } & Record<string, unknown>> = [
      { type: "response.created", response: { id: "r1", model: "m", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.content_part.added", ...at, part: { ...part, text: "" } },
      { type: "response.output_text.delta", ...at, delta: text },
      { type: "response.output_text.done", ...at, text },
      { type: "response.content_part.done", ...at, part },
      { type: "response.output_item.done", output_index: 0, item: { ...item, content: [part] } },
      {
        type: "response.incomplete",
        response: {
          id: "r1",
          status: "incomplete",
          incomplete_details: details,
          usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
        },
      },
    ]
    const sse = frames.map((f) => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join("")
    return new Response(sse, { headers: { "content-type": "text/event-stream" } })
  },
})

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

beforeEach(() => {
  seen = []
})

async function runCli(provider: string, model: string, format: string) {
  const args = ["--skip-quota", "--no-header", "--output-format", format, "--prompt", "go"]
  const p = Bun.spawn(["bun", "--preload", PRELOAD, "src/index.ts", ...args], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 80_000,
    env: {
      ...ISO.env,
      NODE_ENV: "test",
      MA_TEST_FETCH_TARGET: `http://127.0.0.1:${server.port}`,
      MINIMAL_AGENT_TRANSPORT: "fetch",
      MINIMAL_AGENT_AUTH_FILE: AUTH_FILE,
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_PROVIDER: provider,
      MINIMAL_AGENT_MODEL: model,
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

const last = (stdout: string) =>
  JSON.parse(stdout.trimEnd().split("\n").at(-1) as string) as Record<string, unknown>

const INCOMPLETE = { outcome: "truncated", truncatedReason: "response_incomplete" }

/** The frame, the end of the `result` line, a text on stderr, and the exit code. */
const FRAMES = [
  // The output limit: core continues the reply up to its cap. That end is not a failure.
  ["max_output_tokens", { reason: "max_output_tokens" }, { outcome: "truncated" }, "", 0],
  ["content_filter", { reason: "content_filter" }, { stopReason: "refusal" }, "", 0],
  ["a new reason", { reason: "new_limit" }, INCOMPLETE, "(new_limit)", 1],
  ["no reason", null, INCOMPLETE, "(no reason given)", 1],
] as const

describe.skipIf(!HAVE_PLUGINS)("response.incomplete to the exit code (e2e)", () => {
  for (const [provider, model, , path] of PROVIDERS) {
    for (const [name, frame, end, text, code] of FRAMES) {
      it(`${provider}, ${name}: exit ${code}`, async () => {
        details = frame
        const run = await runCli(provider, model, "json")
        // The request went to the Responses URL of this provider, so its parser read the frame.
        expect(new Set(seen)).toEqual(new Set([path]))
        const result = last(run.stdout)
        expect(result).toMatchObject({ type: "result", ...end })
        expect(String(result.text)).toStartWith("the answer")
        expect("truncatedReason" in result).toBe(code === 1)
        expect(run.stderr).toContain(text)
        expect(run.exitCode).toBe(code)
      }, 90_000)
    }
  }

  for (const format of ["text", "stream-json", "open-responses"]) {
    it(`openai, a new reason, ${format}: exit 1`, async () => {
      details = { reason: "new_limit" }
      const run = await runCli("openai", "gpt-6-luna", format)
      expect(run.stderr).toContain("error: The provider ended the reply before it was complete")
      if (format === "text") expect(run.stdout).toContain("the answer")
      else if (format === "stream-json") expect(last(run.stdout)).toMatchObject(INCOMPLETE)
      else {
        expect(last(run.stdout)).toMatchObject({
          status: "incomplete",
          incomplete_details: { reason: "response_incomplete" },
        })
      }
      expect(run.exitCode).toBe(1)
    }, 90_000)
  }
})
