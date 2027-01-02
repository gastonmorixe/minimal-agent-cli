/**
 * `--resume` of a session with a past rewind: the replay prints one marker row,
 * and the note of a "Rewind and stop" goes to the model with the next message.
 * A session with no rewind resumes as before.
 *
 * The test spawns the real CLI with the fixture provider of
 * `resume-continue.test.ts`, in a temp home.
 *
 * @module startup/resume-rewind.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { cleanSpawnEnv } from "../e2e/clean-spawn-env.ts"
import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const TMP_ROOT = join(CLI_ROOT, "tmp")
mkdirSync(TMP_ROOT, { recursive: true })
const ROOT = mkdtempSync(join(TMP_ROOT, "resume-rewind-"))
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

const SID = "4c1d2e3f-5a6b-4c7d-8e9f-1a2b3c4d5e6f"
const NOTE = "The user went back to prompt 2. (rewind at 11:20:07)"
const AT = "2027-01-01T11:20:07.000Z"

/** A temp home with one session: a prompt, a reply, then a possible rewind record. */
function makeHome(name: string, withRewind: boolean) {
  const home = join(ROOT, name)
  const sessions = join(home, ".minimal-agent", "sessions")
  mkdirSync(sessions, { recursive: true })
  const store = SessionStore.open({
    sid: SID,
    model: "resume-fixture-model",
    cwd: CLI_ROOT,
    systemHash: "",
    toolsHash: "",
    agentVersion: "test",
    dir: sessions,
  })
  store.appendUser("kept prompt")
  store.appendAssistant([{ type: "text", text: "kept reply" }], "end_turn")
  if (withRewind) {
    const counts = { prompts: 1, replies: 1, toolCalls: 0, firstTs: AT, lastTs: AT }
    const record = {
      kind: "history_edit",
      ts: AT,
      targetUserId: "gone",
      backupSid: `${SID}-backup-01`,
      droppedRecordCount: 2,
      mode: "stop",
      removed: { ...counts, firstNumber: 2, lastNumber: 2 },
      notePending: { firstRemoved: 2, lastRemoved: 2, filesThatStay: [], text: NOTE },
    }
    writeFileSync(store.path, `${JSON.stringify(record)}\n`, { flag: "a" })
  }
  return { home, sessions }
}

/** Run the CLI with the rewind switch on (`1`) or off (`0`). */
async function runCli(home: string, args: string[], ux: "0" | "1" = "1") {
  const child = join(import.meta.dir, "fixtures", "resume-kill-child.ts")
  const p = Bun.spawn(["bun", "run", child, "--skip-quota", "--formatter", "cat", ...args], {
    cwd: CLI_ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30000,
    env: {
      ...cleanSpawnEnv(),
      ...tempHomeSpawnEnv(),
      MINIMAL_AGENT_REWIND_UX: ux,
      NODE_ENV: "test",
      TZ: "UTC",
      MINIMAL_AGENT_TEST_AUTH: "1",
      MINIMAL_AGENT_PROVIDER: "resume-fixture",
      MINIMAL_AGENT_MODEL: "resume-fixture-model",
      MINIMAL_AGENT_PLUGIN_SIBLINGS: join(import.meta.dir, "fixtures", "plugins"),
      MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
      MINIMAL_AGENT_NO_LIVE_AREA: "1",
      HOME: home,
      MINIMAL_AGENT_HOME: join(home, ".minimal-agent"),
      RESUME_TEST_LOG: join(home, "requests.log"),
      RESUME_TEST_MARK: join(home, "mark.txt"),
      RESUME_TEST_KILL_AT_ROUND: "0",
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout: Bun.stripANSI(stdout), stderr }
}

/** The text of the last user record with the word `next`, in the forked session. */
function sentRecord(sessions: string): string {
  const fork = readdirSync(sessions).find(
    (f) => /^[0-9a-f-]{36}\.jsonl$/.test(f) && !f.includes(SID),
  )
  return (
    readFileSync(join(sessions, fork ?? ""), "utf8")
      .split("\n")
      .findLast((line) => line.includes('"kind":"user"') && line.includes("next")) ?? ""
  )
}

describe("--resume after a rewind", () => {
  it("prints one marker row, and the next message carries the note", async () => {
    const { home, sessions } = makeHome("rewound", true)
    const idle = await runCli(home, ["--resume", SID])
    expect(idle.exitCode).toBe(0)
    expect(idle.stdout.match(/^.*↶.*$/gm)).toEqual(["↶ Rewound to prompt 2 · 11:20"])
    expect(idle.stdout.indexOf("↶")).toBeGreaterThan(idle.stdout.indexOf("kept reply"))
    expect(idle.stdout).not.toContain("went back")

    rmSync(sessions, { recursive: true, force: true })
    makeHome("rewound", true)
    const sent = await runCli(home, ["--resume", SID, "-p", "next"])
    expect(sent.exitCode).toBe(0)
    const record = sentRecord(sessions)
    expect(record.split(NOTE)).toHaveLength(2)
    expect(record.indexOf("next")).toBeLessThan(record.indexOf(NOTE))
  }, 60000)

  it.each(["json", "stream-json"])(
    "the %s output route carries the note too",
    async (format) => {
      const { home, sessions } = makeHome(`rewound-${format}`, true)
      const sent = await runCli(home, ["--resume", SID, "-p", "next", "--output-format", format])
      expect(sent.exitCode).toBe(0)
      expect(sentRecord(sessions).split(NOTE)).toHaveLength(2)
    },
    60000,
  )

  it("a record of the old flow prints a row only with the switch on", async () => {
    const { home, sessions } = makeHome("old", false)
    const old = { kind: "history_edit", ts: AT, targetUserId: "gone" }
    const line = JSON.stringify({ ...old, backupSid: `${SID}-backup-01`, droppedRecordCount: 2 })
    writeFileSync(join(sessions, `${SID}.jsonl`), `${line}\n`, { flag: "a" })
    for (const ux of ["0", "1"] as const) {
      const idle = await runCli(home, ["--resume", SID], ux)
      expect(idle.exitCode).toBe(0)
      expect(idle.stdout).toContain("kept reply")
      expect(idle.stdout.match(/^.*↶.*$/gm) ?? []).toHaveLength(ux === "1" ? 1 : 0)
    }
  }, 60000)

  it("with the switch off, the next message carries no note", async () => {
    const { home, sessions } = makeHome("off", true)
    const sent = await runCli(home, ["--resume", SID, "-p", "next"], "0")
    expect(sent.exitCode).toBe(0)
    expect(sentRecord(sessions)).toContain("next")
    expect(sentRecord(sessions)).not.toContain("(rewind at")
  }, 60000)

  it("a session with no rewind prints no marker and sends no note", async () => {
    const { home, sessions } = makeHome("plain", false)
    const idle = await runCli(home, ["--resume", SID])
    expect(idle.exitCode).toBe(0)
    expect(idle.stdout).toContain("kept reply")
    expect(idle.stdout).not.toContain("↶")

    rmSync(sessions, { recursive: true, force: true })
    makeHome("plain", false)
    const sent = await runCli(home, ["--resume", SID, "-p", "next"])
    expect(sent.exitCode).toBe(0)
    expect(sentRecord(sessions)).toContain("next")
    expect(sentRecord(sessions)).not.toContain("(rewind at")
  }, 60000)
})
