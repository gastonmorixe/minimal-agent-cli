/**
 * `ctx.terminal` in the real live REPL, in a real private PTY: the start, the
 * probe, the work feed, and the cleanup on each exit path. The test plays the
 * terminal: it answers the probe and types the keys.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { readFileSync, rmSync } from "node:fs"
import { join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { oscPayloads, recordOsc } from "../test-utils/osc-recorder.ts"
import { waitFor } from "../test-utils/wait-for.ts"

const CLI_ROOT = join(import.meta.dir, "../..")
const PLUGINS = join(CLI_ROOT, "src/test-utils/fixtures/terminal-plugins")
const NO_PLUGINS = join(CLI_ROOT, "src/test-utils/fixtures/no-such-dir")
const PROBE = "\x1b]7501;?\x1b\\\x1b[>0q\x1b[c"
const REPLIES = "\x1b]7501;?\x1b\\\x1bP>|iTerm2 3.7.11\x1b\\\x1b[?62;4;52c"
const PROBED_TITLE = "probe iTerm2 3.7.11 ?"
const TIMEOUT = 30_000

const home = isolatedCliEnv({ prefix: "ma-terminal-signals-" })
const MARK = join(home.home, "mark")
afterAll(() => home.cleanup())

function start(mode: string, plugins = PLUGINS) {
  let out = ""
  const decoder = new TextDecoder()
  const closed = Promise.withResolvers<void>()
  const proc = Bun.spawn(["bun", "run", "src/test-utils/fixtures/terminal-signals-pty-driver.ts"], {
    cwd: CLI_ROOT,
    terminal: {
      cols: 100,
      rows: 30,
      data(_term, data) {
        out += decoder.decode(data, { stream: true })
      },
      exit: () => closed.resolve(),
    },
    env: {
      ...home.env,
      MINIMAL_AGENT_AUTH_FILE: join(home.home, "auth.json"),
      // Only the probe of this feature goes out.
      MINIMAL_AGENT_NO_SYNC: "1",
      MINIMAL_AGENT_NERD_GLYPH_CELLS: "1",
      TERM: "xterm-256color",
      TMUX: undefined,
      STY: undefined,
      TS_MARK: MARK,
      TS_MODE: mode,
      TS_PLUGINS: plugins,
    },
  })
  const killer = setTimeout(() => proc.kill("SIGKILL"), TIMEOUT - 5_000)
  return {
    proc,
    out: () => out,
    osc: () => recordOsc(out),
    type: (text: string) => proc.terminal?.write(text),
    until: (what: string, probe: () => boolean) =>
      waitFor(probe, {
        timeoutMs: 10_000,
        intervalMs: 5,
        what,
        onTimeout: () => JSON.stringify(out.slice(-2_000)),
      }),
    /** Wait for the end of the process and of its output. Gives the exit code. */
    async end(): Promise<number | null> {
      await proc.exited
      clearTimeout(killer)
      await Promise.race([closed.promise, Bun.sleep(500)])
      proc.terminal?.close()
      return proc.exitCode
    },
  }
}

type Run = ReturnType<typeof start>

async function quit(t: Run): Promise<number | null> {
  t.type("\x03")
  await t.until("the quit question", () => t.out().includes("Quit?"))
  t.type("\x03")
  return t.end()
}

/** One reset for each code, status before title, and no state after it. */
function expectClean(t: Run): void {
  const log = t.osc()
  expect(log.broken).toEqual([])
  expect(log.titleStack.map(({ op, code }) => `${op} ${code}`)).toEqual(["save 2", "restore 2"])
  expect(oscPayloads(log, 2).filter((p) => p === "")).toHaveLength(1)
  expect(oscPayloads(log, 2).at(-1)).toBe("")
  expect(oscPayloads(log, 7501).filter((p) => p === "state=clear")).toHaveLength(1)
  const clear = log.osc.find((r) => r.payload === "state=clear")?.offset ?? Number.NaN
  expect(clear).toBeLessThan(log.titleStack.at(-1)?.offset ?? Number.NaN)
}

describe("terminal signals in the live REPL", () => {
  test(
    "a session: start, probe, work, and exit by Ctrl+C twice",
    async () => {
      const t = start("run")
      await t.until("the probe", () => t.out().includes(PROBE))
      // The prompt was on the screen before the first signal.
      const prompt = t.out().indexOf("❯")
      expect(prompt).toBeGreaterThan(-1)
      expect(prompt).toBeLessThan(t.osc().titleStack[0]?.offset ?? -1)

      t.type(REPLIES)
      await t.until("the probe result", () => oscPayloads(t.osc(), 2).includes(PROBED_TITLE))
      t.type("hello")
      await t.until("the typed text", () => t.out().includes("hello"))
      t.type("\r")
      await t.until("the reply", () => t.out().includes("GOT"))
      // No byte of the three replies is in the prompt.
      await t.until("the exact prompt", () => t.out().includes('GOT"hello"'))
      const states = () => oscPayloads(t.osc(), 7501).filter((p) => p !== "?")
      const idle = "state=idle:app=fixture"
      const working = "state=working:app=fixture"
      await t.until("the idle record", () => states().length >= 3)
      expect(states()).toEqual([idle, working, idle])

      expect(await quit(t)).toBe(0)
      expect(states()).toEqual([idle, working, idle, "state=clear"])
      expectClean(t)
    },
    TIMEOUT,
  )

  test(
    "no plugin asks: no sequence and no query",
    async () => {
      const t = start("run", NO_PLUGINS)
      await t.until("the prompt", () => t.out().includes("❯"))
      t.type("hello")
      await t.until("the typed text", () => t.out().includes("hello"))
      t.type("\r")
      await t.until("the reply", () => t.out().includes('GOT"hello"'))
      expect(await quit(t)).toBe(0)
      expect(t.osc()).toEqual({ osc: [], queries: [], titleStack: [], broken: [] })
    },
    TIMEOUT,
  )

  test(
    "a SIGTERM at the first byte of the title: the reset comes",
    async () => {
      const t = start("sigterm")
      const code = await t.end()
      expect(oscPayloads(t.osc(), 2)[0]).toBe("fixture")
      expect({ code, signal: t.proc.signalCode }).toEqual({ code: 143, signal: null })
      expectClean(t)
    },
    TIMEOUT,
  )

  for (const closed of [true, false]) {
    test(
      `SIGHUP, terminal ${closed ? "closed" : "open"}: the exit guard completes`,
      async () => {
        rmSync(MARK, { force: true })
        const t = start("hangup")
        const bars = () => oscPayloads(t.osc(), 9)
        await t.until("the repeated bar", () => bars().length >= 3)
        if (closed) t.proc.terminal?.close()
        else t.proc.kill("SIGHUP")
        const code = await t.end()
        expect({ code, signal: t.proc.signalCode }).toEqual({ code: 129, signal: null })
        expect(readFileSync(MARK, "utf8")).toBe("saved")
        if (closed) return
        expect(bars().at(-1)).toBe("4;0;0")
        expectClean(t)
      },
      TIMEOUT,
    )
  }

  test(
    "the REPL throws: the resets, then the crash record, and the same error",
    async () => {
      const t = start("throw")
      expect(await t.end()).toBe(3)
      expect(t.out()).toContain("CAUGHT REPL-FAILED")
      expectClean(t)
      expect(oscPayloads(t.osc(), 7501).slice(-2)).toEqual([
        "state=clear",
        "state=error:app=fixture",
      ])
    },
    TIMEOUT,
  )
})
