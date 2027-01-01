/**
 * The stderr line for a retry after a reply with no answer, on the one-shot routes whose
 * stdout does not show a retry. Real CLI process, fake server.
 *
 * @module e2e/empty-reply-line.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-empty-reply-home-" })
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

const chunk = (delta: object, finish_reason: string | null) =>
  `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
const THOUGHT = chunk({ reasoning_content: "hmm" }, null)
const GOOD = `${chunk({ content: "the end" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`

/** Stdout with no times and no ids: they differ in each run. */
const fixed = (stdout: string) =>
  stdout
    .replace(/"(durationMs|created_at|completed_at)":\s*\d+/g, '"$1":0')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "ID")

describe.skipIf(!siblingPluginPresent("ma-llm-generic-endpoint-plugin"))(
  "a reply with no answer (e2e)",
  () => {
    for (const [format, name, bad, why] of [
      ["json", "an empty reply", "", "the server sent an empty reply"],
      ["open-responses", "an empty reply", "", "the server sent an empty reply"],
      ["json", "only a thought", THOUGHT, "stream_closed_without_terminal"],
      ["open-responses", "only a thought", THOUGHT, "stream_closed_without_terminal"],
    ] as const) {
      it(`${format}, ${name}: one stderr line, and the stdout of a good run`, async () => {
        const good = await runCli(format, GOOD)
        const run = await runCli(format, bad, GOOD)
        expect([good.exitCode, good.requests, good.stderr]).toEqual([0, 1, ""])
        expect([run.exitCode, run.requests]).toEqual([0, 2])
        expect(run.stderr).toMatch(/^· retrying, attempt 2 in 2\.\ds \([^)]*\)\n$/)
        expect(run.stderr).toContain(`(${why})`)
        expect(fixed(run.stdout)).toBe(fixed(good.stdout))
        expect(good.stdout).toContain("the end")
      }, 130_000)
    }
  },
)
