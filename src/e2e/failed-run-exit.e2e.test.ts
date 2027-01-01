/**
 * The exit code of the real CLI process when the run returns `failed`. A fake
 * server asks for the same failing `Read` each time, so the repeat breaker
 * stops the run (`repeated_tool_error`). A script must read exit code 1 and
 * the reason on each one-shot route.
 *
 * @module e2e/failed-run-exit.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const HAVE_PLUGINS = siblingPluginPresent("ma-llm-generic-endpoint-plugin")
const REASON = "The tool Read failed 4 times with the same input. The turn stopped."

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-failed-run-home-" })

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ object: "list", data: [] })
    await req.text()
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "fake" }
    const call = {
      index: 0,
      id: `call_${crypto.randomUUID()}`,
      type: "function",
      function: {
        name: "Read",
        arguments: JSON.stringify({ file_path: join(ISO.home, "absent.txt") }),
      },
    }
    const frames = [
      { ...base, choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: null }] },
      {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
      },
    ]
    const sse = [...frames.map((f) => JSON.stringify(f)), "[DONE]"].map((d) => `data: ${d}\n\n`)
    return new Response(sse.join(""), { headers: { "content-type": "text/event-stream" } })
  },
})

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

async function runCli(format: string) {
  const args = ["--skip-quota", "--no-header", "--output-format", format, "--prompt", "go"]
  const p = Bun.spawn(["bun", "src/index.ts", ...args], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 80_000,
    env: {
      ...ISO.env,
      NODE_ENV: "test",
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_PROVIDER: "generic-endpoint",
      MINIMAL_AGENT_MODEL: "fake",
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe.skipIf(!HAVE_PLUGINS)("a run that the repeat breaker stops (e2e)", () => {
  it("text: the reason is on stderr, exit 1", async () => {
    const run = await runCli("text")
    expect(run.stderr).toContain(`error: ${REASON}\n`)
    expect(run.stdout).not.toContain(REASON)
    expect(run.exitCode).toBe(1)
  }, 90_000)

  for (const format of ["json", "stream-json", "open-responses"]) {
    it(`${format}: the reason is in the output, exit 1`, async () => {
      const run = await runCli(format)
      const lines = run.stdout
        .trimEnd()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>)
      const reason = { code: "repeated_tool_error", message: REASON }
      if (format === "open-responses") {
        expect(lines.at(-1)).toMatchObject({ status: "failed", error: reason })
      } else {
        expect(lines.find((l) => l.type === "error")).toMatchObject(reason)
        expect(lines.at(-1)).toMatchObject({ type: "result", outcome: "failed" })
      }
      expect(run.exitCode).toBe(1)
    }, 90_000)
  }
})
