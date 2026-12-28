/**
 * A one-shot run and a skill tool that changes data, through the real CLI and
 * a fake server. The run starts in the ask mode, so the tool is refused. With
 * `--mode none`, or with the tool allowed in the config, it runs.
 *
 * @module e2e/skill-read-only-mode.e2e.test
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const HAVE_PLUGINS = ["ma-llm-generic-endpoint-plugin", "ma-skills-plugin", "ma-ask-mode-plugin"]
  .map((p) => siblingPluginPresent(p))
  .every(Boolean)
const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-read-only-home-" })
const SKILLS = join(ISO.home, "test-skills")
/** The script of the skill makes this file: proof that the tool ran. */
const MARKER = join(SKILLS, "notes", "added")
const CONFIG = join(ISO.home, "test-config.json")

interface Body {
  messages: Array<{ role: string; content: unknown }>
}
let seen: Body[] = []

/** The first reply calls NotesAdd, the second one ends the turn. */
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ object: "list", data: [] })
    seen.push((await req.json()) as Body)
    const call = {
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "NotesAdd", arguments: "{}" },
    }
    const first = seen.length === 1
    const frame = {
      id: "c1",
      object: "chat.completion.chunk",
      created: 1,
      model: "fake",
      choices: [
        {
          index: 0,
          delta: first ? { tool_calls: [call] } : { content: "done" },
          finish_reason: first ? "tool_calls" : "stop",
        },
      ],
    }
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  },
})

function writeConfig(ask?: Record<string, string[]>): void {
  const roots = { project: false, projectClaudeCode: false, homeShared: false, userAgent: false }
  const plugins = {
    "ma-skills": { roots, extraRoots: [SKILLS] },
    ...(ask ? { "ask-mode": { modes: { ask: { permissions: ask } } } } : {}),
  }
  writeFileSync(CONFIG, JSON.stringify({ plugins }))
}

mkdirSync(join(SKILLS, "notes"), { recursive: true })
writeFileSync(join(SKILLS, "notes", "add.sh"), "#!/bin/sh\ntouch added\necho added\n", {
  mode: 0o755,
})
const TOOLS = JSON.stringify([
  {
    name: "NotesAdd",
    description: "Add a note.",
    parameters: { type: "object", properties: {} },
    handler: { type: "script", path: "add.sh" },
    readOnly: false,
  },
])
writeFileSync(
  join(SKILLS, "notes", "SKILL.md"),
  `---\nname: notes\ndescription: Keep notes.\nmetadata:\n  tools: ${JSON.stringify(TOOLS)}\n---\n# Notes\n`,
)

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

beforeEach(() => {
  seen = []
  rmSync(MARKER, { force: true })
  writeConfig()
})

/** Run one prompt. Gives the exit code and the messages of the second request. */
async function run(...args: string[]) {
  const p = Bun.spawn(["bun", "src/index.ts", "--skip-quota", ...args, "--prompt", "add a note"], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 40_000,
    env: {
      ...ISO.env,
      NODE_ENV: "test",
      MINIMAL_AGENT_CONFIG: CONFIG,
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_PROVIDER: "generic-endpoint",
      MINIMAL_AGENT_MODEL: "fake",
    },
  })
  const [exitCode, stderr] = await Promise.all([
    p.exited,
    new Response(p.stderr).text(),
    new Response(p.stdout).text(),
  ])
  if (exitCode !== 0) throw new Error(`exit ${exitCode}: ${stderr}`)
  return JSON.stringify(seen[1]?.messages.at(-1) ?? null)
}

describe.skipIf(!HAVE_PLUGINS)("a changing skill tool in a one-shot run (e2e)", () => {
  it("is refused by default, and the script does not run", async () => {
    const result = await run()
    expect(result).toContain("is not permitted in ASK mode")
    // The real request body offers the tool and does not have the field.
    expect(JSON.stringify(seen[0])).toContain("NotesAdd")
    expect(JSON.stringify(seen)).not.toContain("readOnly")
    expect(result).toContain("Do not get the same effect with Bash")
    expect(existsSync(MARKER)).toBe(false)
  }, 60_000)

  it("runs with --mode none", async () => {
    expect(await run("--mode", "none")).toContain("added")
    expect(existsSync(MARKER)).toBe(true)
  }, 60_000)

  it("runs in the ask mode when the config allows this one tool", async () => {
    writeConfig({ allow: ["*", "NotesAdd"] })
    expect(await run()).toContain("added")
    expect(existsSync(MARKER)).toBe(true)
  }, 60_000)
})
