/**
 * The real CLI process when the Anthropic server closes each stream after
 * `message_start`, with no end and no text. The run stops after a few retries.
 * A script must read exit code 1 and the reason on each one-shot route. The
 * waits are real (2, 4 and 8 s), so the routes run at the same time.
 *
 * The plugin has a fixed https URL. A preload in the child sends each request
 * to the fake server of this test. The token is synthetic.
 *
 * @module e2e/anthropic-cut.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const HAVE_PLUGINS = siblingPluginPresent("ma-llm-anthropic-plugin")
const HINT = "The server closed the stream with no answer. Try again, or change the prompt."
const MESSAGE = "Stopped after 3 retries: the server closed the stream with no answer."

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-anthropic-cut-" })
const AUTH_FILE = join(ISO.agentHome, "auth.jsonc")
const PRELOAD = join(ISO.home, "fetch-to-local.ts")
mkdirSync(ISO.agentHome, { recursive: true })
new AuthStore({ path: AUTH_FILE }).set("anthropic-plan-oauth", "test-login", {
  tokenType: "oauth",
  accessToken: "synthetic-token",
  expiresAt: Date.now() + 86_400_000,
})

/** The requests of each route. The route is the first part of the local path. */
const requests = new Map<string, number>()

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const { pathname } = new URL(req.url)
    if (req.method !== "POST" || !pathname.endsWith("/v1/messages")) {
      return Response.json({ data: [] })
    }
    await req.text()
    const route = pathname.split("/")[1] ?? ""
    requests.set(route, (requests.get(route) ?? 0) + 1)
    const start = {
      type: "message_start",
      message: { id: "m", model: "m", usage: { input_tokens: 3, output_tokens: 1 } },
    }
    return new Response(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  },
})

writeFileSync(
  PRELOAD,
  `const real = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  return real("http://127.0.0.1:${server.port}/" + process.env.MA_TEST_ROUTE + url.pathname + url.search, init)
}
`,
)

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

async function runCli(format: string) {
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
      MA_TEST_ROUTE: format,
      MINIMAL_AGENT_TRANSPORT: "fetch",
      MINIMAL_AGENT_AUTH_FILE: AUTH_FILE,
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_PROVIDER: "anthropic",
      MINIMAL_AGENT_MODEL: "claude-haiku-5-5",
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe.skipIf(!HAVE_PLUGINS)("an Anthropic server that always cuts the reply (e2e)", () => {
  for (const format of ["text", "json", "stream-json", "open-responses"]) {
    it.concurrent(`${format}: 4 requests, the reason, exit 1`, async () => {
      const run = await runCli(format)
      expect(requests.get(format)).toBe(4)
      expect(run.exitCode).toBe(1)
      if (format === "text") {
        expect(run.stdout).toBe("")
        expect(run.stderr).toContain(HINT)
        // The user sees the first wait. The text route does not repeat the line within 2 minutes.
        expect(run.stderr.split("attempt 2 after 2.0s")).toHaveLength(2)
        expect(run.stderr).not.toContain("· retrying")
        return
      }
      const line = "· retrying, attempt 2 in 2.0s (stream_closed_without_terminal)\n"
      expect(run.stderr).toBe(format === "stream-json" ? "" : line)
      const lines = run.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      if (format === "stream-json") {
        const waits = lines.filter((line) => line.phase === "retrying")
        expect(waits.map((line) => line.nextDelayMs)).toEqual([2000, 4000, 8000])
      }
      const reason = { code: "no_answer", message: MESSAGE }
      if (format === "open-responses") {
        expect(lines.at(-1)).toMatchObject({ status: "failed", error: reason })
      } else {
        expect(lines.find((line) => line.type === "error")).toMatchObject({ ...reason, hint: HINT })
        expect(lines.at(-1)).toMatchObject({ type: "result", outcome: "waiting" })
      }
    }, 90_000)
  }
})
