/**
 * `ma-terminal-plugin` and `ma-rex-plugin` in the real CLI: each one alone,
 * both in the two load orders, and none. Neither one may change the work of the
 * other. See `terminal-status.e2e.test.ts` for the status itself.
 *
 * @module e2e/terminal-plugins-pair.e2e.test
 */
import { afterEach, describe, expect, test } from "bun:test"

import { oscPayloads } from "../test-utils/osc-recorder.ts"
import { siblingPluginOrSkip } from "../test-utils/sibling-repo.ts"
import {
  STATUS_FIXTURE_REPLY,
  STATUS_FIXTURE_TITLE,
} from "./fixtures/ma-llm-status-fixture-plugin/index.ts"
import {
  AGENT_NAME,
  type CliRun,
  FAKE_BLOCK,
  type RunOptions,
  startCli,
  stopAll,
} from "./fixtures/ma-llm-status-fixture-plugin/run-cli.ts"

const TIMEOUT = 60_000
const label = "terminal plugin pair e2e"
const HAVE_PLUGINS = [
  "ma-terminal-plugin",
  "ma-rex-plugin",
  "ma-title-plugin",
  "ma-sideband-plugin",
].every((name) => siblingPluginOrSkip(name, { label }))

const PROMPT = "fix the login page bug please case:say"
const TERMINAL = "ma-terminal-plugin"
const REX = "ma-rex-plugin"

/** The signals of one session. Each code has its own order. */
const SIGNALS = {
  status: ["idle: Ready", "working: Working", "done: Finished", "clear: "],
  title: [`${AGENT_NAME} · project`, `${STATUS_FIXTURE_TITLE} · ${AGENT_NAME}`, ""],
  bar: ["4;3;0", "4;0;0", "4;0;0"],
  queries: ["status", "name", "fence"],
  titleStack: ["save 0", "restore 0"],
}
const NO_SIGNALS = { status: [], title: [], bar: [], queries: [], titleStack: [] }

function signals(t: CliRun): Record<keyof typeof SIGNALS, string[]> {
  const log = t.osc()
  return {
    status: t.statuses().map((status) => status.text),
    title: oscPayloads(log, 0),
    bar: oscPayloads(log, 9),
    queries: log.queries.map((query) => query.name),
    titleStack: log.titleStack.map(({ op, code }) => `${op} ${code}`),
  }
}

/** The names that the pane got. */
function renames(t: CliRun): string[] {
  const start = `block rename -- ${FAKE_BLOCK} `
  return t.rex.calls().flatMap((call) => {
    const at = call.indexOf(start)
    return at === -1 ? [] : [call.slice(at + start.length)]
  })
}

/** One session: a prompt, a title, a reply, and the exit. */
async function session(options: RunOptions): Promise<CliRun> {
  const t = startCli({ terminal: "bar", ...options })
  const has = (plugin: typeof TERMINAL | typeof REX): boolean =>
    (options.plugins ?? [TERMINAL, REX]).includes(plugin) && options.settings === undefined
  await t.ready()
  await t.submit(PROMPT)
  await t.until("the reply", () => t.text().includes(STATUS_FIXTURE_REPLY))
  await t.until("the title call", () => t.requests().some((r) => r.round === "title"))
  if (has(TERMINAL)) await t.status("done: Finished")
  if (has(REX) && (options.rex ?? "ok") === "ok") {
    await t.until("the name of the pane", () => t.rex.label() === STATUS_FIXTURE_TITLE)
  }
  expect(await t.quit()).toBe(0)
  return t
}

afterEach(stopAll)

describe.skipIf(!HAVE_PLUGINS)("the terminal plugin and the rex plugin", () => {
  test(
    "the terminal plugin alone",
    async () => {
      const t = await session({ plugins: [TERMINAL] })
      expect(signals(t)).toEqual(SIGNALS)
      expect(t.rex.calls()).toEqual([])
    },
    TIMEOUT,
  )

  test(
    "the rex plugin alone",
    async () => {
      const t = await session({ plugins: [REX] })
      expect(signals(t)).toEqual(NO_SIGNALS)
      expect(t.osc().osc.filter((record) => record.code === 7)).toEqual([])
      expect(renames(t)).toEqual([STATUS_FIXTURE_TITLE, "shell"])
      expect(t.rex.label()).toBe("shell")
    },
    TIMEOUT,
  )

  test.each([
    ["terminal first", [TERMINAL, REX]],
    ["rex first", [REX, TERMINAL]],
  ] as const)(
    "both, %s",
    async (_name, plugins) => {
      const t = await session({ plugins })
      expect(signals(t)).toEqual(SIGNALS)
      expect(renames(t)).toEqual([STATUS_FIXTURE_TITLE, "shell"])
      expect(t.rex.label()).toBe("shell")
    },
    TIMEOUT,
  )

  test.each(["hang", "fail"] as const)(
    "both, and rex calls %s: the status is correct and the exit is fast",
    async (rex) => {
      const t = startCli({ terminal: "bar", rex })
      await t.ready()
      await t.submit(PROMPT)
      await t.status("done: Finished")
      await t.until("a call of rex", () => t.rex.calls().length > 0)
      const start = performance.now()
      t.proc.kill("SIGTERM")
      expect(await t.end()).toBe(143)
      expect(performance.now() - start).toBeLessThan(2_000)
      expect(signals(t)).toEqual(SIGNALS)
      expect(t.rex.label()).toBe("shell")
    },
    TIMEOUT,
  )

  test(
    "both, and rex hangs at the exit: the terminal is clean and the exit is fast",
    async () => {
      const t = startCli({ terminal: "bar" })
      await t.ready()
      await t.submit(PROMPT)
      await t.status("done: Finished")
      await t.until("the name of the pane", () => t.rex.label() === STATUS_FIXTURE_TITLE)
      t.rex.setMode("hang")
      const start = performance.now()
      t.proc.kill("SIGTERM")
      expect(await t.end()).toBe(143)
      expect(performance.now() - start).toBeLessThan(2_000)
      expect(signals(t)).toEqual(SIGNALS)
      // The plugin tried: one more read, which did not end.
      expect(t.rex.calls()).toHaveLength(3)
    },
    TIMEOUT,
  )

  test.each([
    [
      "off in the config file",
      { settings: { terminal: { enabled: false }, rex: { enabled: false } } },
    ],
    ["absent", { plugins: [] }],
  ])(
    "both %s: no byte and no call",
    async (_name, options) => {
      const t = await session(options)
      expect(signals(t)).toEqual(NO_SIGNALS)
      const codes = new Set(t.osc().osc.map((record) => record.code))
      for (const code of [0, 1, 2, 7, 9, 99, 777, 7501]) expect(codes.has(code)).toBe(false)
      expect(t.rex.calls()).toEqual([])
    },
    TIMEOUT,
  )
})
