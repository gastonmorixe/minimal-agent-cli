/**
 * A server that answers a stream request with one JSON body: the real CLI process
 * ends by itself, and it says what is wrong. It shows no text of the server.
 *
 * @module e2e/not-a-stream.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-not-a-stream-home-" })
let replies: string[] = []
let requests = 0

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ object: "list", data: [] })
    await req.text()
    return new Response(replies[Math.min(requests++, replies.length - 1)])
  },
})

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

/** One run. Request `n` gets `bodies[n]`. The last one repeats. */
async function runCli(format: string, ...bodies: string[]) {
  replies = bodies
  requests = 0
  const args = ["--skip-quota", "--no-header", "--output-format", format, "--prompt", "go"]
  const p = Bun.spawn(["bun", "src/index.ts", ...args], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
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
  return { exitCode, stdout, stderr, requests }
}

const TEXT = "sk-secret-0123456789"
const ANSWER = JSON.stringify({
  id: "c",
  object: "chat.completion",
  choices: [{ index: 0, message: { role: "assistant", content: TEXT }, finish_reason: "stop" }],
  usage: { prompt_tokens: 5, completion_tokens: 7 },
})
const ERROR = JSON.stringify({ error: { message: TEXT, code: "invalid_request_error" } })

describe.skipIf(!siblingPluginPresent("ma-llm-generic-endpoint-plugin"))("no stream (e2e)", () => {
  for (const format of ["text", "json"]) {
    for (const [name, body, count, text] of [
      ["a JSON answer", ANSWER, 4, "did not send a stream"],
      ["a permanent JSON error", ERROR, 1, "invalid_request_error"],
    ] as const) {
      it(`${format}, ${name}: exit 1 and a true text`, async () => {
        const run = await runCli(format, body)
        expect([run.exitCode, run.requests]).toEqual([1, count])
        const shown = run.stdout + run.stderr
        expect(shown).toContain(text)
        expect(shown).not.toContain("empty reply")
        expect(shown).not.toContain(TEXT)
      }, 70_000)
    }
  }
})
