/**
 * The status in the terminal while background items run: the real CLI with the
 * real `ma-terminal-plugin`, `ma-sub-agents-plugin` and `ma-background-plugin`,
 * in a private PTY.
 *
 * No sub-agent and no job starts. The test puts one `running` record in the
 * store of the session, and a `sleep` process of the test plays the item. The
 * heartbeat of the plugin reads the store each second, as for a real item.
 *
 * The present core gives no `outcome` at the end of a turn. So a good end shows
 * `Turn ended`. With `outcome` it shows `Finished`. {@link ENDS} has the two.
 *
 * @module e2e/terminal-background.e2e.test
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { siblingPluginOrSkip } from "../test-utils/sibling-repo.ts"
import {
  type CliRun,
  startCli,
  stopAll,
  type TestPlugin,
} from "./fixtures/ma-llm-status-fixture-plugin/run-cli.ts"

const TIMEOUT = 60_000
const label = "terminal background e2e"
const PLUGINS: readonly TestPlugin[] = [
  "ma-terminal-plugin",
  "ma-sub-agents-plugin",
  "ma-background-plugin",
]
const HAVE_PLUGINS = [...PLUGINS, "ma-title-plugin", "ma-sideband-plugin"].every((name) =>
  siblingPluginOrSkip(name, { label }),
)

const READY = "idle: Ready"
const WORKING = "working: Working"
const WAITING = "working: Waiting for 1 background task"
const ENDS = ["idle: Turn ended", "done: Finished"]
/** Longer than the hold of 1.5 s after a turn and two heartbeats. */
const QUIET_MS = 4_000
/** The prompt of the item that ended selects this round of the fake model. */
const NEXT_ROUND = "case:think:1500"

const WORKER_SID = "9c1a4f2e-0b3d-4a6c-8e1f-2d3c4b5a6978"
const texts = (t: CliRun): string[] => t.statuses().map((status) => status.text)
const ended = (t: CliRun): boolean => ENDS.includes(texts(t).at(-1) ?? "")

const sleepers: Bun.Subprocess[] = []

function sleeper(): Bun.Subprocess {
  const child = Bun.spawn(["/bin/sleep", "120"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: {},
  })
  sleepers.push(child)
  return child
}

/** A background item. `end` gives its result and stops its process. */
interface Item {
  end(): Promise<void>
}

/** Put a running sub-agent in the store of the session. */
function startSubAgent(t: CliRun): Item {
  const sessions = join(t.home, ".minimal-agent", "sessions")
  const child = sleeper()
  const at = new Date().toISOString()
  const record = {
    id: "A1",
    sid: WORKER_SID,
    label: "fake",
    type: "inline",
    model: "fake",
    task: "fake",
    isolation: "fresh",
    workspace: "inherit-cwd",
    spawnedAt: at,
    status: { kind: "running", pid: child.pid, startedAt: at, progress: { tools: 0, tokens: 0 } },
    depth: 1,
    leadSid: t.sid,
  }
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, `${t.sid}.subagents.jsonl`), `${JSON.stringify(record)}\n`)
  return {
    async end() {
      const result = { short: NEXT_ROUND, tokens: 0, tools: 0 }
      writeFileSync(join(sessions, `${WORKER_SID}.result.json`), JSON.stringify(result))
      child.kill("SIGKILL")
      await child.exited
    },
  }
}

/** Put a running job in the store of the session. `0`: no time limit. */
function startJob(t: CliRun, timeoutMs: number): Item {
  const sessions = join(t.home, ".minimal-agent", "sessions")
  const folder = join(sessions, `${t.sid}.bgjobs`)
  const child = sleeper()
  const at = new Date().toISOString()
  const statusPath = join(folder, "j1.status.json")
  const record = {
    id: "J1",
    command: "fake",
    description: NEXT_ROUND,
    cwd: t.home,
    runnerPid: child.pid,
    timeoutMs,
    spawnedAt: at,
    status: { kind: "running", pid: child.pid, startedAt: at },
    logPath: join(folder, "j1.log"),
    statusPath,
  }
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(sessions, `${t.sid}.bgjobs.jsonl`), `${JSON.stringify(record)}\n`)
  return {
    async end() {
      const sidecar = { v: 1, id: "J1", phase: "exited", startedAt: at, endedAt: at, exitCode: 0 }
      writeFileSync(statusPath, JSON.stringify(sidecar))
      child.kill("SIGKILL")
      await child.exited
    },
  }
}

/** Start a turn of 3 s, and the item in it. */
async function turnWith(start: (t: CliRun) => Item): Promise<{ t: CliRun; item: Item }> {
  const t = startCli({ plugins: PLUGINS })
  await t.ready()
  await t.submit("fix the login page bug please case:think:3000")
  await t.status(WORKING)
  return { t, item: start(t) }
}

afterEach(async () => {
  await stopAll()
  for (const child of sleepers) child.kill("SIGKILL")
  await Promise.all(sleepers.splice(0).map((child) => child.exited))
})

describe.skipIf(!HAVE_PLUGINS)("a background item after the end of the turn", () => {
  test.each([
    ["a sub-agent", startSubAgent],
    ["a job with a limit of 10 minutes", (t: CliRun) => startJob(t, 600_000)],
  ])(
    "%s: the count shows, and no end before the last turn",
    async (_name, start) => {
      const { t, item } = await turnWith(start)
      await t.status(WAITING)
      await Bun.sleep(QUIET_MS)
      expect(texts(t)).toEqual([READY, WORKING, WAITING])

      await item.end()
      await t.until("the end of the last turn", () => ended(t))
      // No end shows between the count and the turn that the item started.
      expect(texts(t).slice(0, -1)).toEqual([READY, WORKING, WAITING, WORKING])
      const prompts = t.requests().filter((request) => request.round === "think")
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.prompt).toContain(NEXT_ROUND)
      expect(await t.quit()).toBe(0)
    },
    TIMEOUT,
  )

  test(
    "a job with no limit: the end of the turn shows",
    async () => {
      const { t } = await turnWith((run) => startJob(run, 0))
      await t.until("the end of the turn", () => ended(t))
      await Bun.sleep(QUIET_MS)
      expect(texts(t).slice(0, -1)).toEqual([READY, WORKING])
      expect(t.text()).toContain("J1")
    },
    TIMEOUT,
  )
})
