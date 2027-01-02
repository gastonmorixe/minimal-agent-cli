/**
 * The status of the agent in the terminal: the real CLI with the real
 * `ma-terminal-plugin` and `ma-rex-plugin`, in a private PTY. The test records
 * each byte and plays the terminal, the model and the `rex` program.
 *
 * Core tells how a turn ended (`outcome` and `stopReason`), so each end has its
 * own status. Only a clean end shows `done`.
 *
 * The test of the compiled binary runs only with `MA_E2E_BINARY=<path>`. Make
 * the binary with the options of a release:
 * `bun run scripts/compile.ts --mode dev --bytecode --no-smoke --outfile <path>`.
 *
 * @module e2e/terminal-status.e2e.test
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { oscPayloads } from "../test-utils/osc-recorder.ts"
import { siblingPluginOrSkip } from "../test-utils/sibling-repo.ts"
import {
  STATUS_FIXTURE_DIR,
  STATUS_FIXTURE_QUESTION,
  STATUS_FIXTURE_REPLY,
  STATUS_FIXTURE_TITLE,
} from "./fixtures/ma-llm-status-fixture-plugin/index.ts"
import {
  AGENT_NAME,
  assertIsolated,
  type CliRun,
  changedModes,
  FAKE_BLOCK,
  iterm2Tab,
  PROBE,
  REAL_AGENT_HOME,
  RUN_ROOT,
  startCli,
  stopAll,
} from "./fixtures/ma-llm-status-fixture-plugin/run-cli.ts"

const TIMEOUT = 60_000
const label = "terminal status e2e"
const HAVE_PLUGINS = [
  "ma-terminal-plugin",
  "ma-rex-plugin",
  "ma-title-plugin",
  "ma-sideband-plugin",
].every((name) => siblingPluginOrSkip(name, { label }))

const READY = "idle: Ready"
const WORKING = "working: Working"
const BLOCKED = "blocked/question: Needs your answer"
const ENDED = "done: Finished"
const FAILED = "error: Stopped with an error"
const CUT = "error: Stopped before the reply was complete"
const REFUSED = "error: Stopped by the provider"
const CLEAR = "clear: "
const CRASHED = "error: Closed unexpectedly"
/** The codes of the terminal plugin. */
const CODES = [0, 1, 2, 7, 9, 99, 777, 7501]

/** The title plugin makes no title for a very short prompt. */
const ask = (script: string): string => `fix the login page bug please case:${script}`
const texts = (t: CliRun): string[] => t.statuses().map((status) => status.text)
const bars = (t: CliRun): string[] =>
  oscPayloads(t.osc(), 9).filter((payload) => payload.startsWith("4;"))

/** The time of the request of the turn, as the fake model saw it. */
function requestTime(t: CliRun): number {
  return t.requests().find((request) => request.round !== "title")?.at ?? Number.NaN
}

/** Wait until the title is in the tab and in the pane. */
async function titled(t: CliRun): Promise<void> {
  await t.until("the title in the tab", () =>
    oscPayloads(t.osc(), 0).includes(`${STATUS_FIXTURE_TITLE} · ${AGENT_NAME}`),
  )
  const title = `${STATUS_FIXTURE_TITLE} · ${AGENT_NAME}`
  expect(iterm2Tab(t.out())).toMatchObject({ tab: title, window: title })
  await t.until("the name of the pane", () => t.rex.label() === STATUS_FIXTURE_TITLE)
}

/** After the end: each signal has its reset, and the pane has its old name. */
function expectClean(t: CliRun, last: readonly string[] = [CLEAR]): void {
  const log = t.osc()
  expect(log.broken).toEqual([])
  expect(texts(t).slice(-last.length)).toEqual([...last])
  expect(texts(t).filter((text) => text === CLEAR)).toHaveLength(1)
  expect(log.titleStack.map(({ op, code }) => `${op} ${code}`)).toEqual(["save 0", "restore 0"])
  expect(oscPayloads(log, 0).at(-1)).toBe("")
  expect(iterm2Tab(t.out())).toMatchObject({ tab: "shell", window: "shell" })
  if (bars(t).length > 0) expect(bars(t).at(-1)).toBe("4;0;0")
  const directories = oscPayloads(log, 7)
  expect(directories.at(-1)).toBe(directories[0])
  expect(changedModes(t.out())).toEqual([])
  expect(t.rex.label()).toBe("shell")
}

/** No sequence and no query of the two plugins. */
function expectSilent(t: CliRun): void {
  const log = t.osc()
  expect(log.osc.filter(({ code }) => code !== null && CODES.includes(code))).toEqual([])
  expect(log.queries).toEqual([])
  expect(log.titleStack).toEqual([])
  expect(log.broken).toEqual([])
}

afterEach(stopAll)

describe("isolation of the runs", () => {
  const root = join(RUN_ROOT, "isolation")
  const fakeRex = join(root, "fake", "rex")
  const otherRex = join(root, "other", "rex")
  const good: Record<string, string | undefined> = {
    HOME: root,
    MINIMAL_AGENT_HOME: join(root, "agent"),
    MINIMAL_AGENT_AUTH_FILE: join(root, "agent", "auth.jsonc"),
    REX_BLOCK: FAKE_BLOCK,
    REX_BIN_DIR: join(root, "fake"),
    PATH: `${join(root, "fake")}:/usr/bin:/bin`,
  }

  test("the check accepts a test folder and refuses real data", () => {
    for (const path of [fakeRex, otherRex]) {
      mkdirSync(join(path, ".."), { recursive: true })
      writeFileSync(path, "#!/bin/sh\n", { mode: 0o755 })
    }
    const link = join(root, "link")
    try {
      symlinkSync(REAL_AGENT_HOME, link)
      const check = (change: Record<string, string | undefined>) => () =>
        assertIsolated({ ...good, ...change }, fakeRex)
      expect(check({})).not.toThrow()
      const real = "is not below the test folder"
      expect(check({ MINIMAL_AGENT_HOME: REAL_AGENT_HOME })).toThrow(real)
      expect(check({ MINIMAL_AGENT_HOME: link })).toThrow(real)
      expect(check({ HOME: join(REAL_AGENT_HOME, "..") })).toThrow(real)
      expect(check({ MINIMAL_AGENT_AUTH_FILE: join(REAL_AGENT_HOME, "auth.jsonc") })).toThrow(real)
      expect(check({ MINIMAL_AGENT_HOME: undefined })).toThrow("MINIMAL_AGENT_HOME is absent")
      expect(check({ MINIMAL_AGENT_AUTH_FILE: undefined })).toThrow("AUTH_FILE is absent")
      expect(check({ OSC7577_TOKEN: "fake" })).toThrow("OSC7577_TOKEN is present")
      expect(check({ REX_SERVER: "fake" })).toThrow("REX_SERVER is present")
      expect(check({ REX_BLOCK: FAKE_BLOCK.replace("dead", "beef") })).toThrow("REX_BLOCK")
      expect(check({ REX_BIN_DIR: join(root, "other") })).toThrow("is not the fake rex")
      expect(check({ PATH: `${good.PATH}:${join(root, "other")}` })).toThrow("is not the fake rex")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("a run with the real agent home does not start", () => {
    const start = () => startCli({ env: { MINIMAL_AGENT_HOME: REAL_AGENT_HOME } })
    expect(start).toThrow("MINIMAL_AGENT_HOME is not below the test folder")
  })
})

describe.skipIf(!HAVE_PLUGINS)("working has no gap", () => {
  test(
    "a silent think of 12 s, with the status record",
    async () => {
      const t = startCli()
      await t.ready()
      await t.submit(ask("think:12000"))
      await t.status(ENDED, 25_000)
      expect(texts(t)).toEqual([READY, WORKING, ENDED])
      const [, working, ended] = t.statuses()
      // The model sends its first byte 4 s after the request.
      expect((working?.at ?? Number.NaN) - requestTime(t)).toBeLessThan(1_000)
      expect((ended?.at ?? Number.NaN) - requestTime(t)).toBeGreaterThanOrEqual(12_000)
      // This terminal supports the record, so it needs no bar.
      expect(bars(t)).toEqual([])
    },
    TIMEOUT,
  )

  test(
    "a silent think of 12 s, with the progress bar",
    async () => {
      const t = startCli({ terminal: "bar", settings: { terminal: { signal: "progress" } } })
      await t.ready()
      await t.submit(ask("think:12000"))
      await t.until("the end of the bar", () => bars(t).at(-1) === "4;0;0", 25_000)
      expect(t.statuses()).toEqual([])
      expect(
        bars(t)
          .slice(0, -1)
          .every((payload) => payload === "4;3;0"),
      ).toBe(true)
      const times = t
        .osc()
        .osc.filter((record) => record.code === 9)
        .map((record) => t.timeOf(record.offset))
      // At the start, after 5 s, after 10 s, and the end.
      expect(times.length).toBeGreaterThanOrEqual(4)
      expect((times[0] ?? Number.NaN) - requestTime(t)).toBeLessThan(1_000)
      expect((times.at(-1) ?? Number.NaN) - requestTime(t)).toBeGreaterThanOrEqual(12_000)
      const gaps = times.slice(1).map((time, index) => time - (times[index] ?? Number.NaN))
      // Some terminals hide a bar after 15 s.
      expect(Math.max(...gaps)).toBeLessThan(10_000)
      expect(await t.quit()).toBe(0)
      expect(bars(t).at(-1)).toBe("4;0;0")
    },
    TIMEOUT,
  )

  test(
    "a queued prompt: no end shows between the two turns",
    async () => {
      const t = startCli()
      await t.ready()
      await t.submit(ask("think:1500"))
      await t.status(WORKING)
      await t.submit("the second prompt case:think:1500")
      await t.status(ENDED)
      expect(texts(t)).toEqual([READY, WORKING, ENDED])
      expect(t.requests().filter((request) => request.round === "think")).toHaveLength(2)
    },
    TIMEOUT,
  )

  test(
    "a question shows blocked, and the answer shows working",
    async () => {
      const t = startCli({ terminal: "bar" })
      await t.ready()
      await t.submit(ask("ask"))
      await t.status(BLOCKED)
      await t.until("the question", () => t.text().includes(STATUS_FIXTURE_QUESTION))
      await t.until("the paused bar", () => bars(t).at(-1) === "4;4;100")
      // The model gets no request before the answer.
      expect(requestTime(t)).toBeNaN()
      t.type("\r")
      await t.status(ENDED)
      // The bar is a separate write after the status.
      await t.until("the end of the bar", () => bars(t).at(-1) === "4;0;0")
      expect(texts(t)).toEqual([READY, WORKING, BLOCKED, WORKING, ENDED])
      expect(bars(t)).toEqual(["4;3;0", "4;4;100", "4;3;0", "4;0;0"])
    },
    TIMEOUT,
  )
})

describe.skipIf(!HAVE_PLUGINS)("a terminal that removes the status at a directory", () => {
  const directories = (t: CliRun): string[] => oscPayloads(t.osc(), 7)

  test(
    "a cd in a turn: working shows until the end of the turn",
    async () => {
      const t = startCli()
      await t.ready()
      await t.status(READY)
      await t.until("the answer", t.answered)
      expect(iterm2Tab(t.out()).shown).toEqual([READY])
      await t.submit(ask("cd:1500"))
      await t.until("the new directory", () => directories(t).length === 2)
      expect(directories(t)[1]).toEndWith(`/project/${STATUS_FIXTURE_DIR}`)
      await t.status(ENDED)
      expect(iterm2Tab(t.out())).toMatchObject({ shown: [READY, WORKING, ENDED], results: [ENDED] })
      expect(await t.quit()).toBe(0)
      expect(iterm2Tab(t.out()).shown).toEqual([READY, WORKING, ENDED, null])
      expectClean(t)
    },
    TIMEOUT,
  )

  test(
    "SIGCONT: working comes again, and done does not",
    async () => {
      const t = startCli()
      await t.ready()
      await t.submit(ask("think:3000"))
      await t.until("the request", () => !Number.isNaN(requestTime(t)))
      await t.status(WORKING)
      t.proc.kill("SIGCONT")
      await t.until("the directory again", () => directories(t).length === 2)
      await t.status(ENDED)
      expect(iterm2Tab(t.out()).shown).toEqual([READY, WORKING, ENDED])
      t.proc.kill("SIGCONT")
      await t.until("the directory again", () => directories(t).length === 3)
      // The states go out in one tick. This is time for a record that must not come.
      await Bun.sleep(200)
      expect(texts(t)).toEqual([READY, WORKING, WORKING, ENDED])
      expect(iterm2Tab(t.out()).shown).toEqual([READY, WORKING, ENDED])
    },
    TIMEOUT,
  )
})

describe.skipIf(!HAVE_PLUGINS)("the end of a turn", () => {
  test.each([
    ["a good end", "say", ENDED],
    ["a tool call", "tool:500", ENDED],
    ["a retry", "retry", ENDED],
    ["the output limit", "limit", CUT],
    ["a refusal", "refusal", REFUSED],
    // The outcome is `waiting`: the run is paused, and the host can start it again.
    ["an error with no retry", "fatal", FAILED],
    // The outcome is `failed`.
    ["a tool call that fails again and again", "loop", FAILED],
  ])(
    "%s",
    async (_name, script, end) => {
      const t = startCli()
      await t.ready()
      await t.submit(ask(script))
      await t.status(end)
      expect(texts(t)).toEqual([READY, WORKING, end])
      const rounds = t.requests().filter((request) => request.round !== "title")
      if (script !== "say" && script !== "refusal" && script !== "fatal") {
        expect(rounds.length).toBeGreaterThan(1)
      }
    },
    TIMEOUT,
  )

  test(
    "ESC in a turn",
    async () => {
      const t = startCli()
      await t.ready()
      await t.submit(ask("hang"))
      await t.until("the request", () => !Number.isNaN(requestTime(t)))
      expect(texts(t).at(-1)).toBe(WORKING)
      t.type("\x1b")
      await t.status(READY)
      expect(texts(t)).toEqual([READY, WORKING, READY])
    },
    TIMEOUT,
  )

  test(
    "a key press removes the error, and the next turn starts again",
    async () => {
      const t = startCli()
      await t.ready()
      await t.submit(ask("fatal"))
      await t.status(FAILED)
      await t.submit(ask("say"))
      await t.status(ENDED)
      expect(texts(t)).toEqual([READY, WORKING, FAILED, READY, WORKING, ENDED])
    },
    TIMEOUT,
  )
})

describe.skipIf(!HAVE_PLUGINS)("the end of the program", () => {
  /**
   * A run that showed `working`, with the title in the tab and in the pane. The
   * turn can be over already, so do not wait for `working` as the last status.
   */
  async function working(script = "hang"): Promise<CliRun> {
    const t = startCli({ terminal: "bar" })
    await t.ready()
    await t.submit(ask(script))
    await titled(t)
    await t.until("working", () => texts(t).includes(WORKING))
    await t.until("the bar", () => bars(t).includes("4;3;0"))
    return t
  }

  test(
    "a normal exit",
    async () => {
      const t = await working("say")
      await t.status(ENDED)
      expect(await t.quit()).toBe(0)
      expect(texts(t)).toEqual([READY, WORKING, ENDED, CLEAR])
      expectClean(t)
    },
    TIMEOUT,
  )

  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "%s in a turn",
    async (signal, code) => {
      const t = await working()
      t.proc.kill(signal)
      expect(await t.end()).toBe(code)
      expect(t.proc.signalCode).toBeNull()
      expect(texts(t)).toEqual([READY, WORKING, CLEAR])
      expectClean(t)
    },
    TIMEOUT,
  )

  test(
    "an uncaught error in a turn",
    async () => {
      const t = await working("crash:1500")
      expect(await t.end()).toBeGreaterThan(0)
      expect(t.out()).toContain("fixture: crash")
      expect(texts(t)).toEqual([READY, WORKING, CLEAR, CRASHED])
      expectClean(t, [CLEAR, CRASHED])
    },
    TIMEOUT,
  )

  test(
    "SIGKILL leaves the signals, so the check of the other tests can fail",
    async () => {
      const t = await working()
      t.proc.kill("SIGKILL")
      await t.end()
      expect(texts(t)).toEqual([READY, WORKING])
      expect(t.rex.label()).toBe(STATUS_FIXTURE_TITLE)
      expect(() => expectClean(t)).toThrow()
    },
    TIMEOUT,
  )
})

describe.skipIf(!HAVE_PLUGINS)("no sequence", () => {
  test(
    "in the REPL with a pipe",
    async () => {
      const t = startCli({ pipe: `${ask("say")}\n` })
      expect(await t.end()).toBe(0)
      expect(t.out()).toContain(STATUS_FIXTURE_REPLY)
      expectSilent(t)
      expect(t.rex.calls()).toEqual([])
    },
    TIMEOUT,
  )

  test.each([
    ["print mode in a terminal", undefined, {}],
    ["print mode with a pipe", "", {}],
    ["a sub-agent", "", { MINIMAL_AGENT_SUBAGENT_ID: "A1" }],
  ])(
    "in %s",
    async (_name, pipe, env) => {
      const t = startCli({
        args: ["-p", ask("say")],
        env,
        ...(pipe === undefined ? {} : { pipe }),
      })
      expect(await t.end()).toBe(0)
      expect(t.out()).toContain(STATUS_FIXTURE_REPLY)
      expectSilent(t)
      expect(t.rex.calls()).toEqual([])
    },
    TIMEOUT,
  )
})

describe.skipIf(!HAVE_PLUGINS)("the probe", () => {
  test(
    "a terminal that answers",
    async () => {
      const t = startCli()
      await t.ready()
      await t.until("the answer", t.answered)
      // The prompt was on the screen before the first signal.
      const first = t.out().indexOf("\x1b[22;0t")
      expect(first).toBeGreaterThan(-1)
      expect(t.out().indexOf("❯")).toBeGreaterThan(-1)
      expect(t.out().indexOf("❯")).toBeLessThan(first)
      expect(t.out().split(PROBE)).toHaveLength(2)
      await Bun.sleep(300)
      expect(t.prompt()).toBe("")
      expect(t.text()).not.toMatch(/7501|iTerm2|62;4/)
      // The next key is not lost.
      await t.submit(ask("say"))
      await t.status(ENDED)
      expect(t.requests().at(-1)?.prompt).toBe(ask("say"))
    },
    TIMEOUT,
  )

  test(
    "a terminal that stays silent: nothing waits",
    async () => {
      const t = startCli({ terminal: "silent" })
      await t.ready()
      await t.until("the probe", () => t.out().includes(PROBE))
      const probed = t.timeOf(t.out().indexOf(PROBE))
      await t.submit(ask("say"))
      await t.status(ENDED)
      // The limit for the answer is 2 s.
      const worked = t.statuses().find(({ text }) => text === WORKING)?.at ?? Number.NaN
      expect(worked - probed).toBeLessThan(1_500)
      await Bun.sleep(Math.max(0, probed + 2_500 - Date.now()))
      expect(t.prompt()).toBe("")
      expect(texts(t)).toEqual([READY, WORKING, ENDED])
      // The terminal is not known, so it gets no bar.
      expect(bars(t)).toEqual([])
      expect(t.requests().at(-1)?.prompt).toBe(ask("say"))
    },
    TIMEOUT,
  )

  test(
    "a terminal that answers late: the typed text does not change",
    async () => {
      const t = startCli({ terminal: "late" })
      await t.ready()
      t.type("fix the login")
      await t.until("the typed text", () => t.prompt() === "fix the login")
      expect(t.answered()).toBe(false)
      await t.until("the answer", t.answered)
      await Bun.sleep(300)
      expect(t.prompt()).toBe("fix the login")
      t.type(" page case:say")
      await t.until("more text", () => t.prompt() === "fix the login page case:say")
      t.type("\r")
      await t.status(ENDED)
      expect(t.requests().at(-1)?.prompt).toBe("fix the login page case:say")
      expect(t.text()).not.toMatch(/7501|iTerm2|62;4/)
    },
    TIMEOUT,
  )
})

const BINARY = process.env.MA_E2E_BINARY
describe.skipIf(!BINARY)("the compiled binary", () => {
  test(
    "sends the same signals",
    async () => {
      const t = startCli({ terminal: "bar", ...(BINARY ? { binary: BINARY } : {}) })
      await t.ready()
      await t.submit(ask("tool:500"))
      await titled(t)
      await t.status(ENDED)
      // The bar is a separate write after the status.
      await t.until("the end of the bar", () => bars(t).at(-1) === "4;0;0")
      expect(texts(t)).toEqual([READY, WORKING, ENDED])
      expect(bars(t)).toEqual(["4;3;0", "4;0;0"])
      expect(await t.quit()).toBe(0)
      expectClean(t)
    },
    TIMEOUT,
  )
})
