/**
 * Todo 035 through the real CLI: a fake server refuses the tool call of each
 * reply and ends it normally. The CLI sends exactly one more request, then
 * stops with a warning. The second run has the argv and the env of a worker
 * that `SubAgentsSpawnAgent` starts (`buildSpawnPlan`), so a sub-agent does
 * the same.
 *
 * @module e2e/tool-calls-not-run.e2e.test
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const HAVE_PLUGINS =
  siblingPluginPresent("ma-llm-generic-endpoint-plugin") &&
  siblingPluginPresent("ma-turn-recovery-plugin")
const LEAD_SID = "a2a2a2a2-0000-4000-8000-000000000001"
const CHILD_SID = "a2a2a2a2-0000-4000-8000-000000000002"

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-not-run-home-" })

interface Body {
  messages: Array<{ role: string; content: unknown }>
}
let seen: Body[] = []

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ object: "list", data: [] })
    seen.push((await req.json()) as Body)
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "fake" }
    const frames = [
      { ...base, choices: [{ index: 0, delta: { content: "NOTICE" }, finish_reason: null }] },
      {
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1 },
        mtplx_stats: { tool_calls_dropped: 1, tool_calls_dropped_reason: "undeclared_parameter" },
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

beforeEach(() => {
  seen = []
})

async function runCli(args: string[], env: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", "src/index.ts", "--skip-quota", ...args], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 40_000,
    env: {
      ...ISO.env,
      NODE_ENV: "test",
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_PROVIDER: "generic-endpoint",
      MINIMAL_AGENT_MODEL: "fake",
      ...env,
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

/** The notice kinds and the outcome in stream-json output. */
function readStream(stdout: string) {
  const events = stdout
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as { type: string; notice?: { kind: string }; outcome?: string })
  return {
    notices: events.flatMap((e) => (e.type === "notice" ? [e.notice?.kind] : [])),
    outcome: events.find((e) => e.type === "run_finished")?.outcome,
  }
}

const ONE_CONTINUATION = {
  notices: ["tool_calls_not_run_continuing", "tool_calls_not_run_stopped"],
  outcome: "completed",
}

function expectOneContinuation(): void {
  expect(seen).toHaveLength(2)
  const roles = seen[1]?.messages.map((m) => m.role).filter((r) => r !== "system")
  expect(roles).toEqual(["user", "assistant", "user"])
  const last = JSON.stringify(seen[1]?.messages.at(-1))
  expect(last).toContain("Use all of those tools again.")
  expect(last).not.toContain("undeclared_parameter")
}

describe.skipIf(!HAVE_PLUGINS)("a server that refuses each tool call (e2e)", () => {
  it("a normal run sends one more request, then stops with a warning", async () => {
    const format = ["--output-format", "stream-json"]
    const run = await runCli(["--session-id", LEAD_SID, ...format, "--prompt", "do the work"])
    expect(run.exitCode).toBe(0)
    expectOneContinuation()
    expect(readStream(run.stdout)).toEqual(ONE_CONTINUATION)
  }, 60_000)

  it("a sub-agent sends one more request too", async () => {
    const run = await runCli(
      [
        "--session-id",
        CHILD_SID,
        "--no-header",
        "--mode",
        "none",
        "--output-format",
        "stream-json",
        "--disable-plugin",
        "intercom",
        "--prompt",
        "do the work",
      ],
      {
        MINIMAL_AGENT_SUBAGENT_DEPTH: "1",
        MINIMAL_AGENT_SUBAGENT_LEAD: LEAD_SID,
        MINIMAL_AGENT_SUBAGENT_ID: "A1",
        MINIMAL_AGENT_SUBAGENT_SID: CHILD_SID,
      },
    )
    expect(run.exitCode).toBe(0)
    expectOneContinuation()
    expect(readStream(run.stdout)).toEqual(ONE_CONTINUATION)
  }, 60_000)
})
