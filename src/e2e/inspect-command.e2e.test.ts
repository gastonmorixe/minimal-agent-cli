import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const sid = "abcd1111-0000-4000-8000-0123456789ab"
let home: string
let dir: string
let store: SessionStore

beforeEach(() => {
  mkdirSync("./tmp", { recursive: true })
  home = mkdtempSync(join(process.cwd(), "tmp/inspect-cli-"))
  dir = join(home, ".minimal-agent", "sessions")
  store = SessionStore.open({
    sid,
    dir,
    cwd: process.cwd(),
    model: "offline-test",
    agentVersion: "test",
    systemHash: "sys",
    toolsHash: "tools",
  })
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function files() {
  return readdirSync(dir)
    .sort()
    .map((name) => [name, readFileSync(join(dir, name), "utf8")])
}

async function inspect(...args: string[]) {
  const before = files()
  const child = Bun.spawn(["bun", "run", "src/index.ts", "sessions", "inspect", ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...cleanSpawnEnv(),
      ...tempHomeSpawnEnv(),
      HOME: home,
      MINIMAL_AGENT_HOME: join(home, ".minimal-agent"),
    },
  })
  // Keep stdin open. A prompt reader would block instead of exiting.
  const timeout = setTimeout(() => child.kill(), 4000)
  try {
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(files()).toEqual(before)
    return { code, out, err }
  } finally {
    clearTimeout(timeout)
    await child.stdin.end()
  }
}

test("last stops before the response and next restores it without adding a draft", async () => {
  store.appendUser("saved question")
  store.appendAssistant([{ type: "text", text: "saved answer" }], "end_turn")
  // Core extracts drafts from block arrays, not legacy string records.
  store.appendUser([{ type: "text", text: "unsent draft" }])
  const last = await inspect("last", "--debug", "--no-color")
  expect(last.err).toBe("")
  expect(last.code).toBe(0)
  expect(last.out).toContain("last request (history only)")
  expect(last.out).toContain("offline-test")
  expect(last.out).toContain("saved question")
  expect(last.out).not.toContain("saved answer")
  expect(last.out).not.toContain("unsent draft")
  const next = await inspect("abcd1111", "--next", "--debug", "--verbose")
  expect(next.err).toBe("")
  expect(next.code).toBe(0)
  expect(next.out).toContain("next context (history only)")
  expect(next.out).toContain("saved answer")
  expect(next.out).not.toContain("unsent draft")
})

test("verbose alone expands tool results from the last request", async () => {
  store.appendUser("question")
  store.appendAssistant([{ type: "tool_use", id: "call", name: "Read", input: {} }], "tool_use")
  store.appendToolResult({
    type: "tool_result",
    tool_use_id: "call",
    content: `${"x".repeat(120)}\nresult tail`,
  })
  store.appendAssistant([{ type: "text", text: "final response" }], "end_turn")
  const last = await inspect(sid, "--verbose")
  expect(last.err).toBe("")
  expect(last.code).toBe(0)
  expect(last.out).toContain("result tail")
  expect(last.out).not.toContain("final response")
})

test("no recorded request or invalid input fails without starting a turn", async () => {
  store.appendUser("draft only")
  const empty = await inspect("last")
  expect(empty.code).toBe(1)
  expect(empty.err).toContain("no recorded assistant response")
  expect(empty.out).toBe("")
  const extra = await inspect("last", "--prompt", "never send")
  expect(extra.code).toBe(2)
  expect(extra.err).toContain("usage: sessions inspect")
  expect(extra.out).toBe("")
})
