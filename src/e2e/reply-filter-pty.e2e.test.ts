/**
 * The reply filter with a blocked event loop, in a real private PTY.
 *
 * When the loop is blocked for more than 50 ms, the hold timer and the read of
 * the remaining answer are due together. If the timer runs first and the
 * filter releases at once, the answer becomes typed text. The filter must let
 * one more read occur before the release.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { TrialResult } from "../test-utils/fixtures/reply-filter-pty-driver.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const STATUS = "\x1b]7501;?\x1b\\"
const NAME = "\x1bP>|iTerm2 3.7.11\x1b\\"
const FENCE = "\x1b[?62;4;52c"
const REPLIES = STATUS + NAME + FENCE
/** The 7 cuts that leave a part with a hold of only 50 ms. */
const NAME_AT = STATUS.length
const FENCE_AT = STATUS.length + NAME.length
const CUTS = [1, 2, 3, NAME_AT + 1, NAME_AT + 2, FENCE_AT + 1, FENCE_AT + 2]
const PHASES = ["d", "t", "i"]
const TRIALS = PHASES.flatMap((phase) => CUTS.map((cut) => ({ phase, cut })))

async function runDriver(extraRead: boolean): Promise<TrialResult[]> {
  const dir = mkdtempSync(join(tmpdir(), "reply-filter-pty-"))
  let out = ""
  let seen = 0
  const proc = Bun.spawn(["bun", "run", "src/test-utils/fixtures/reply-filter-pty-driver.ts"], {
    cwd: join(import.meta.dir, "../.."),
    terminal: {
      cols: 200,
      rows: 24,
      data(term, data) {
        out += new TextDecoder().decode(data)
        for (;;) {
          const end = out.indexOf("\n", seen)
          if (end === -1) return
          const [word, n] = out.slice(seen, end).trim().split(" ")
          seen = end + 1
          const trial = TRIALS[Number(n)]
          if (!trial) continue
          if (word === "READY") term.write(REPLIES.slice(0, trial.cut))
          if (word === "BLOCKED") {
            term.write(REPLIES.slice(trial.cut))
            writeFileSync(join(dir, n ?? ""), "")
          }
        }
      },
    },
    env: {
      ...cleanSpawnEnv(),
      TERM: "xterm-256color",
      HOME: dir,
      MINIMAL_AGENT_HOME: join(dir, "agent"),
      MINIMAL_AGENT_AUTH_FILE: join(dir, "auth.json"),
      RF_DIR: dir,
      RF_PHASES: TRIALS.map((t) => t.phase).join(""),
      RF_EXTRA_READ: extraRead ? "1" : "0",
    },
  })
  const timer = setTimeout(() => proc.kill("SIGKILL"), 25_000)
  try {
    await proc.exited
    const json = /RESULT (.*)/.exec(out)?.[1]
    if (!json) throw new Error(`no result from the driver: ${JSON.stringify(out.slice(-500))}`)
    return JSON.parse(json) as TrialResult[]
  } finally {
    clearTimeout(timer)
    proc.terminal?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

function summary(results: TrialResult[]) {
  const label = (i: number) => `${TRIALS[i]!.phase}${TRIALS[i]!.cut}`
  return {
    count: results.length,
    timerFirst: results.flatMap((r, i) => (r.timerFirst ? [label(i)] : [])),
    leaks: results.flatMap((r, i) => (r.bytes !== "" || r.text !== "" ? [label(i)] : [])),
  }
}

describe("reply filter with a blocked event loop", () => {
  test("one more read before the release: no answer leaks", async () => {
    const results = await runDriver(true)
    const s = summary(results)
    expect(s.count).toBe(TRIALS.length)
    // The dangerous order occurred: the hold timer ran before the waiting read.
    expect(s.timerFirst).not.toEqual([])
    expect(s.leaks).toEqual([])
    for (const r of results)
      expect(r.replies.map((x) => x.kind)).toEqual(["status", "name", "fence"])
  }, 30_000)

  test("control: without the extra read, each trial with the timer first leaks", async () => {
    const s = summary(await runDriver(false))
    expect(s.count).toBe(TRIALS.length)
    expect(s.timerFirst).not.toEqual([])
    expect(s.leaks).toEqual(s.timerFirst)
  }, 30_000)
})
