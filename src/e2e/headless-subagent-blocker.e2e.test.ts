/**
 * A headless lead (`-p`) must not end while its own worker runs, and it must
 * get the blocker that the worker posts (spec 60, section 6, D1 + D2 of the
 * ma-sub-agents plugin).
 *
 * The test spawns the REAL CLI (`src/index.ts`) with `-p` and
 * `--output-format stream-json`, the scripted fixture provider
 * (`fixtures/ma-llm-subagent-blocker-fixture-plugin`), the text stub plugin
 * and the real ma-sub-agents plugin of the sibling checkout (skip when
 * absent).
 *
 * Fake worker, no model: before the run the test seeds the lead store with
 * one `running` record. Its pid is a `bun -e` child of the test. The child
 * sleeps, appends one blocker line to `<leadSid>.mailbox.jsonl`, writes its
 * result sentinel and exits. Round 1 of the lead answers with text and calls
 * no tool, so the turn tries to end at once.
 *
 * 1. The `turn.willStop` hook holds the run, then halts with the blocker
 *    body. Round 2 holds `NEED-KEY-7`, stdout has that round before the
 *    result line, the exit code is 0, and the worker was not killed (its
 *    sentinel exists).
 * 2. Negative control: with `MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT=0` there is
 *    only round 1, and the run ends before the worker posts. (The test does
 *    not check the mail file: the lead is gone before the worker posts.)
 *
 * @module e2e/headless-subagent-blocker.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"

const HAVE_SUB = siblingPluginPresent("ma-sub-agents-plugin")
if (!HAVE_SUB) {
  const msg = `headless-subagent-blocker: ma-sub-agents-plugin not found at ${SIBLING_REPO_ROOT}`
  // CI must not skip this suite with no message.
  if (process.env.CI) throw new Error(`${msg} (CI is set)`)
  console.warn(`skip: ${msg}`)
}
const CLI_ROOT = join(import.meta.dir, "..", "..")
const TMP_ROOT = join(CLI_ROOT, "tmp")
mkdirSync(TMP_ROOT, { recursive: true })
const HOME_DIR = mkdtempSync(join(TMP_ROOT, "headless-subagent-blocker-"))
const PLUGINS = join(HOME_DIR, "plugins")
const SESSIONS = join(HOME_DIR, ".minimal-agent", "sessions")
mkdirSync(PLUGINS)
mkdirSync(SESSIONS, { recursive: true })
for (const [name, dir] of [
  [
    "ma-llm-subagent-blocker-fixture-plugin",
    join(import.meta.dir, "fixtures", "ma-llm-subagent-blocker-fixture-plugin"),
  ],
  [
    "ma-text-stub-fixture-plugin",
    join(CLI_ROOT, "src", "startup", "fixtures", "plugins", "ma-text-stub-fixture-plugin"),
  ],
  ["ma-sub-agents-plugin", join(SIBLING_REPO_ROOT, "ma-sub-agents-plugin")],
  // The sideband codec: core renders the hook halt note with it.
  ["ma-sideband-plugin", join(SIBLING_REPO_ROOT, "ma-sideband-plugin")],
] as const) {
  if (existsSync(dir)) symlinkSync(dir, join(PLUGINS, name))
}

/** Pids of the fake workers that this file started. Only these are killed. */
const workers: Bun.Subprocess[] = []

afterAll(() => {
  for (const w of workers) if (w.exitCode === null) w.kill("SIGKILL")
  rmSync(HOME_DIR, { recursive: true, force: true })
})

/** Exact env keys that the child must not get from the test process. */
const DROPPED_KEYS: ReadonlySet<string> = new Set([
  "MINIMAL_AGENT_WRAP_UP_TOOLS",
  "MINIMAL_AGENT_LEAD_PID",
  "MINIMAL_AGENT_SESSION_ID",
  "MINIMAL_AGENT_DISABLE_SUBAGENTS",
])
/** Env key prefixes that the child must not get from the test process. */
const DROPPED_PREFIXES = ["MINIMAL_AGENT_SUBAGENT_", "MINIMAL_AGENT_BG_"] as const

/** The env of the test process without the worker and session keys of a parent agent. */
function parentEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (DROPPED_KEYS.has(k) || DROPPED_PREFIXES.some((p) => k.startsWith(p))) continue
    env[k] = v
  }
  return env
}

/**
 * Start the fake worker and seed the lead store with its `running` record.
 * The worker sleeps `delayMs`, posts the blocker, writes its sentinel, exits.
 */
function seedWorker(leadSid: string, workerSid: string, delayMs: number): string {
  const mailPath = join(SESSIONS, `${leadSid}.mailbox.jsonl`)
  const resultPath = join(SESSIONS, `${workerSid}.result.json`)
  const blocker = JSON.stringify({
    id: "m-fake-1",
    ts: new Date().toISOString(),
    kind: "blocker",
    from: "A1",
    to: "lead",
    body: "NEED-KEY-7",
  })
  const result = JSON.stringify({ short: "fake worker done", tokens: 0, tools: 0 })
  const script = [
    `const fs = require("node:fs")`,
    `await Bun.sleep(${delayMs})`,
    `fs.appendFileSync(${JSON.stringify(mailPath)}, ${JSON.stringify(`${blocker}\n`)})`,
    `await Bun.sleep(1500)`,
    `fs.writeFileSync(${JSON.stringify(resultPath)}, ${JSON.stringify(result)})`,
  ].join("\n")
  const child = Bun.spawn(["bun", "-e", script], {
    stdin: "ignore",
    stdout: "ignore",
    env: {
      ...parentEnv(),
      ...tempHomeSpawnEnv(),
      HOME: HOME_DIR,
      MINIMAL_AGENT_HOME: join(HOME_DIR, ".minimal-agent"),
    },
  })
  workers.push(child)
  const record = {
    id: "A1",
    sid: workerSid,
    label: "fake",
    type: "inline",
    model: "subagent-blocker-fixture-model",
    task: "fake worker",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: new Date().toISOString(),
    status: {
      kind: "running",
      pid: child.pid,
      startedAt: new Date().toISOString(),
      progress: { tools: 0, tokens: 0 },
    },
    lastPid: child.pid,
    depth: 1,
    leadSid,
  }
  writeFileSync(join(SESSIONS, `${leadSid}.subagents.jsonl`), `${JSON.stringify(record)}\n`)
  return resultPath
}

function spawnLead(name: string, sid: string, extra: Record<string, string> = {}) {
  const log = join(HOME_DIR, `${name}.rounds.log`)
  const p = Bun.spawn(
    [
      "bun",
      "src/index.ts",
      "--skip-quota",
      "--session-id",
      sid,
      "--output-format",
      "stream-json",
      "-p",
      "go",
    ],
    {
      cwd: CLI_ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
      env: {
        ...parentEnv(),
        ...tempHomeSpawnEnv(),
        NODE_ENV: "test",
        MINIMAL_AGENT_TEST_AUTH: "1",
        MINIMAL_AGENT_PROVIDER: "subagent-blocker-fixture",
        MINIMAL_AGENT_MODEL: "subagent-blocker-fixture-model",
        MINIMAL_AGENT_PLUGIN_SIBLINGS: PLUGINS,
        MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
        MINIMAL_AGENT_NO_LIVE_AREA: "1",
        HOME: HOME_DIR,
        MINIMAL_AGENT_HOME: join(HOME_DIR, ".minimal-agent"),
        SUBAGENT_TEST_LOG: log,
        ...extra,
      },
    },
  )
  return { p, stdout: new Response(p.stdout).text(), stderr: new Response(p.stderr).text(), log }
}

function rounds(path: string): string[] {
  if (!existsSync(path)) return []
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
}

describe.skipIf(!HAVE_SUB)("headless lead gets the blocker of its worker", () => {
  it("the lead waits for the worker, and round 2 has the blocker body", async () => {
    const sid = "3a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
    const resultPath = seedWorker(sid, "5c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", 2000)
    const run = spawnLead("ok", sid)
    const [exitCode, stdout, stderr] = await Promise.all([run.p.exited, run.stdout, run.stderr])
    expect({ exitCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({ exitCode: 0, stderr: "" })
    const seen = rounds(run.log)
    expect(seen[0]).toBe("nokey")
    expect(seen.slice(1)).toContain("key")
    const keyAt = stdout.indexOf("ROUND 2 key")
    expect(keyAt).toBeGreaterThan(-1)
    const resultAt = stdout.lastIndexOf('"type":"result"')
    expect(resultAt).toBeGreaterThan(keyAt)
    // The worker was not killed with the lead: its sentinel is there.
    expect(await waitFor(() => existsSync(resultPath), 10_000)).toBe(true)
  }, 60_000)

  it("negative control: with the wait off, only round 1 and the model never sees the blocker", async () => {
    const sid = "4b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e"
    seedWorker(sid, "6d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", 4000)
    const run = spawnLead("nowait", sid, { MINIMAL_AGENT_SUBAGENT_HEADLESS_WAIT: "0" })
    const [exitCode, stdout] = await Promise.all([run.p.exited, run.stdout])
    expect(exitCode).toBe(0)
    expect(rounds(run.log)).toEqual(["nokey"])
    expect(stdout).not.toContain("NEED-KEY-7")
  }, 60_000)
})

async function waitFor(pred: () => boolean, ms: number): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (pred()) return true
    await Bun.sleep(50)
  }
  return pred()
}
