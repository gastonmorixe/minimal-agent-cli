/**
 * Starts the real CLI for the terminal status e2e tests, and plays the terminal
 * and the `rex` program.
 *
 * The child gets an environment made from nothing (the same as `env -i`), a
 * temp agent home, the fake model of this folder, and a fake `rex`.
 * {@link assertIsolated} runs before each start: it stops a run that can reach
 * the real agent home or the real `rex`.
 *
 * @module e2e/fixtures/ma-llm-status-fixture-plugin/run-cli
 */

import { randomUUID } from "node:crypto"
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, sep } from "node:path"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { FakeTerminal } from "../../../test-utils/fake-terminal.ts"
import { isolatedCliEnv } from "../../../test-utils/isolated-cli-env.ts"
import { type OscLog, recordOsc } from "../../../test-utils/osc-recorder.ts"
import { SIBLING_REPO_ROOT } from "../../../test-utils/sibling-repo.ts"
import { waitFor } from "../../../test-utils/wait-for.ts"
import { STATUS_FIXTURE_DIR, STATUS_FIXTURE_MODEL, STATUS_FIXTURE_PROVIDER } from "./index.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..", "..", "..")
/** The agent home and the project of each run are below this folder. */
export const RUN_ROOT = join(CLI_ROOT, "..", "tmp", "build-j")
/** The agent home of the developer. No run may use it. */
export const REAL_AGENT_HOME = process.env.MINIMAL_AGENT_HOME ?? join(homedir(), ".minimal-agent")
/** The block id of the fake Rex pane. */
export const FAKE_BLOCK = "block:00000000-0000-4000-8000-0000deadbeef"
/** The name of the agent in each run. */
export const AGENT_NAME = "Tester"

/** The three queries of the host, in one write. */
export const PROBE = "\x1b]7501;?\x1b\\\x1b[>0q\x1b[c"
const STATUS_REPLY = "\x1b]7501;?\x1b\\"
const NAME_REPLY = "\x1bP>|iTerm2 3.7.11\x1b\\"
const FENCE_REPLY = "\x1b[?62;4;52c"
/** A late reply comes after the host stopped its wait of 2 s. */
const LATE_MS = 3_000

/**
 * How the terminal answers the probe. `status`: it supports OSC 7501. `bar`: a
 * known terminal with no OSC 7501. `silent`: no answer. `late`: the answer of
 * `status`, after 3 s.
 */
export type Terminal = "status" | "bar" | "silent" | "late"

/** The plugins under test. */
export type TestPlugin =
  | "ma-terminal-plugin"
  | "ma-rex-plugin"
  | "ma-sub-agents-plugin"
  | "ma-background-plugin"

/** What {@link startCli} starts. */
export interface RunOptions {
  /** The plugins under test, in their load order. Default: terminal, then rex. */
  plugins?: readonly TestPlugin[]
  /** The `plugins` key of the config file. */
  settings?: Record<string, unknown>
  terminal?: Terminal
  /** More arguments of the CLI. */
  args?: readonly string[]
  /** More environment values. */
  env?: Record<string, string>
  /** `hang`: each `rex` call stays active. `fail`: each call fails. */
  rex?: "ok" | "hang" | "fail"
  /** A compiled binary. It has its own copy of all plugins. */
  binary?: string
  /** With a text: no PTY. The text is stdin, and stdout and stderr are pipes. */
  pipe?: string
}

/** One request that the fake model got. */
export interface FixtureRequest {
  round: string
  prompt: string
  at: number
}

/** One status record. */
export interface StatusRecord {
  /** `<state>: <text>`, or `<state>/<kind>: <text>`. */
  text: string
  /** The time when the test got it. */
  at: number
  offset: number
}

const REX_SCRIPT = `#!/bin/sh
PATH=/usr/bin:/bin
D="$(dirname "$0")/../state"
printf '%s\\n' "$*" >> "$D/calls"
case "$(cat "$D/mode")" in
  hang) trap '' TERM; exec sleep 30 ;;
  fail) exit 1 ;;
esac
case "$5" in
  inspect)
    [ "$6" = "${FAKE_BLOCK}" ] || exit 3
    printf '{"block":{"label":"%s","flavor":"com.superlogical.terminal.shell"}}\\n' "$(cat "$D/label")" ;;
  rename)
    [ "$7" = "${FAKE_BLOCK}" ] || exit 3
    printf '%s' "$8" > "$D/label" ;;
  *) exit 2 ;;
esac
`

/**
 * Make the fake program in a new folder of the OS temp dir. The plugin does not
 * accept a `rex` in a project or in a repository, and {@link RUN_ROOT} is in one.
 */
function makeFakeRex(mode: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ma-fake-rex-")))
  const program = join(root, "bin", "rex")
  const state = join(root, "state")
  mkdirSync(dirname(program))
  mkdirSync(state)
  writeFileSync(program, REX_SCRIPT)
  chmodSync(program, 0o755)
  const setMode = (next: string): void => writeFileSync(join(state, "mode"), next)
  setMode(mode)
  writeFileSync(join(state, "label"), "shell")
  return {
    program,
    /** Change how the next calls behave: `ok`, `hang` or `fail`. */
    setMode,
    /** The name of the pane now. */
    label: () => readFileSync(join(state, "label"), "utf8"),
    /** One line for each call: its arguments. */
    calls: () => readLines(join(state, "calls")),
    remove: () => rmSync(root, { recursive: true, force: true }),
  }
}

function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []
}

/** The real path. For a path that does not exist yet, its parent is resolved. */
function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  return join(realPath(dirname(path)), basename(path))
}

function isProgram(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Throw if a CLI with this environment can use the real agent home, a real Rex
 * pane, or a `rex` program that is not `fakeRex`. It starts nothing.
 */
export function assertIsolated(
  env: Readonly<Record<string, string | undefined>>,
  fakeRex: string,
  root: string = RUN_ROOT,
): void {
  for (const key of ["HOME", "MINIMAL_AGENT_HOME", "MINIMAL_AGENT_AUTH_FILE"]) {
    const value = env[key]
    if (!value) throw new Error(`isolation: ${key} is absent`)
    if (!realPath(value).startsWith(realPath(root) + sep)) {
      throw new Error(`isolation: ${key} is not below the test folder`)
    }
  }
  // Only the names: a value can be a secret.
  for (const key of ["OSC7577_TOKEN", "REX_SERVER", "REX_APP"]) {
    if (env[key] !== undefined) throw new Error(`isolation: ${key} is present`)
  }
  if (env.REX_BLOCK !== FAKE_BLOCK) throw new Error("isolation: REX_BLOCK is not the fake one")
  const dirs = [env.REX_BIN_DIR ?? "", ...(env.PATH ?? "").split(":")]
  const found = dirs.map((dir) => join(dir, "rex")).filter(isProgram)
  if (found.length === 0) throw new Error("isolation: the fake rex is not in the PATH")
  const other = found.find((path) => path !== fakeRex)
  if (other !== undefined) throw new Error(`isolation: ${other} is not the fake rex`)
}

/** Put the plugins of the run in one folder. The loader sorts them by folder name. */
function linkPlugins(home: string, options: RunOptions): string {
  const dir = join(home, "plugins")
  mkdirSync(dir)
  const links = [join(CLI_ROOT, "src/e2e/fixtures/ma-llm-status-fixture-plugin")]
  if (options.binary === undefined) {
    links.push(
      join(CLI_ROOT, "src/startup/fixtures/plugins/ma-text-stub-fixture-plugin"),
      join(SIBLING_REPO_ROOT, "ma-sideband-plugin"),
      join(SIBLING_REPO_ROOT, "ma-title-plugin"),
    )
    const tested = options.plugins ?? ["ma-terminal-plugin", "ma-rex-plugin"]
    links.push(...tested.map((name) => join(SIBLING_REPO_ROOT, name)))
  }
  for (const [index, target] of links.entries()) {
    symlinkSync(target, join(dir, `${index}-${basename(target)}`))
  }
  return dir
}

/** The state of each private mode that is not the normal state of a terminal. */
export function changedModes(log: string): string[] {
  const modes = new Map<string, string>()
  for (const [, list = "", final = ""] of log.matchAll(/\x1b\[\?([0-9;]+)([hl])/g)) {
    for (const mode of list.split(";")) modes.set(mode, final)
  }
  // 25: the cursor shows. 7: lines wrap. All others are off.
  const normal = (mode: string): string => (mode === "25" || mode === "7" ? "h" : "l")
  return [...modes].filter(([mode, final]) => final !== normal(mode)).map((entry) => entry.join(""))
}

/** Read a status payload as `<state>/<kind>: <text>`. */
function readStatus(payload: string): string {
  const fields = new Map(
    payload.split(":").map((field): [string, string] => {
      const at = field.indexOf("=")
      return [field.slice(0, at), field.slice(at + 1)]
    }),
  )
  const kind = fields.has("kind") ? `/${fields.get("kind")}` : ""
  const text = Buffer.from(fields.get("msg") ?? "", "base64").toString("utf8")
  return `${fields.get("state")}${kind}: ${text}`
}

/** What a tab of iTerm2 shows, see {@link iterm2Tab}. */
export interface Iterm2Tab {
  /** Each status that the tab showed, or null for none. An equal one counts one time. */
  shown: (string | null)[]
  /** The records that can notify the user: a `done` or `error` that is new. */
  results: string[]
  tab: string
  window: string
}

/**
 * A small model of iTerm2 3.7.11, from the live test and from its source:
 *
 * - OSC 7 is also a shell prompt. It removes each record that is not `done` or
 *   `error`. A record that comes directly after it stays.
 * - OSC 1 sets the title of the tab, OSC 2 of the window, and OSC 0 both.
 *   `CSI 22` and `CSI 23` have the same numbers.
 *
 * https://github.com/gnachman/iTerm2/blob/master/sources/VT100/iTermProgramStatus.swift
 */
export function iterm2Tab(log: string): Iterm2Tab {
  const titles = { tab: "shell", window: "shell" }
  const stacks: Record<keyof typeof titles, string[]> = { tab: [], window: [] }
  const targets = (code: string): (keyof typeof titles)[] =>
    code === "0" ? ["tab", "window"] : code === "1" ? ["tab"] : ["window"]
  const shown: (string | null)[] = []
  const results: string[] = []
  let status: string | null = null
  const sequence = /\x1b(?:\](0|1|2|7|7501);([^\x07\x1b]*)(?:\x07|\x1b\\)|\[(22|23);([012])t)/g
  for (const match of log.matchAll(sequence)) {
    const [raw, code, payload = "", operation, which = ""] = match
    if (operation === "22") for (const key of targets(which)) stacks[key].push(titles[key])
    else if (operation === "23") {
      for (const key of targets(which)) titles[key] = stacks[key].pop() ?? titles[key]
    } else if (code === "7") {
      if (status !== null && !/^(?:done|error)/.test(status)) status = null
    } else if (code === "7501") {
      if (payload.startsWith("?")) continue
      const next = payload.startsWith("state=clear") ? null : readStatus(payload)
      if (next !== null && next !== status && /^(?:done|error)/.test(next)) results.push(next)
      status = next
    } else for (const key of targets(code ?? "")) titles[key] = payload
    const isReplaced = log.startsWith("\x1b]7501;state=", match.index + raw.length)
    if (!isReplaced && status !== (shown.at(-1) ?? null)) shown.push(status)
  }
  return { shown, results, ...titles }
}

interface Stoppable {
  /** Throw if the run used real data. */
  check(): void
  stop(): Promise<void>
}

const running = new Set<Stoppable>()

/**
 * Stop each process that still runs, check that no run used real data, and
 * remove the files. Call it after each test.
 */
export async function stopAll(): Promise<void> {
  const runs = [...running]
  running.clear()
  try {
    for (const run of runs) run.check()
  } finally {
    await Promise.all(runs.map((run) => run.stop()))
  }
}

/** Start the CLI. */
export function startCli(options: RunOptions = {}) {
  const iso = isolatedCliEnv({
    base: { LANG: "en_US.UTF-8", TERM: "xterm-256color" },
    root: RUN_ROOT,
    prefix: "run-",
  })
  const { home, agentHome } = iso
  const rex = makeFakeRex(options.rex ?? "ok")
  const project = join(home, "project")
  const authFile = join(agentHome, "auth.jsonc")
  const requestLog = join(home, "requests.jsonl")
  const sid = randomUUID()
  mkdirSync(join(project, STATUS_FIXTURE_DIR), { recursive: true })
  mkdirSync(agentHome)
  new AuthStore({ path: authFile }).set(STATUS_FIXTURE_PROVIDER, "fixture", {
    tokenType: "api-key",
    apiKey: "fixture-key",
  })
  writeFileSync(
    join(agentHome, "config.jsonc"),
    JSON.stringify({ plugins: options.settings ?? {} }),
  )
  const env: Record<string, string | undefined> = {
    ...iso.env,
    PATH: `${dirname(rex.program)}:/usr/bin:/bin`,
    REX_BIN_DIR: dirname(rex.program),
    REX_BLOCK: FAKE_BLOCK,
    TERM_PROGRAM: "rex",
    MINIMAL_AGENT_AUTH_FILE: authFile,
    MINIMAL_AGENT_PLUGIN_SIBLINGS: linkPlugins(home, options),
    MINIMAL_AGENT_PROVIDER: STATUS_FIXTURE_PROVIDER,
    MINIMAL_AGENT_MODEL: STATUS_FIXTURE_MODEL,
    MINIMAL_AGENT_AGENT_NAME: AGENT_NAME,
    MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
    // Only the probe of the terminal signals goes out.
    MINIMAL_AGENT_NO_SYNC: "1",
    MINIMAL_AGENT_NERD_GLYPH_CELLS: "1",
    STATUS_FIXTURE_LOG: requestLog,
    ...options.env,
  }
  const cleanup = (): void => {
    iso.cleanup()
    rex.remove()
  }
  try {
    assertIsolated(env, rex.program)
  } catch (error) {
    cleanup()
    throw error
  }

  const program = options.binary
    ? [options.binary]
    : [
        process.execPath,
        "--config=/dev/null",
        "--no-env-file",
        "--no-install",
        "--tsconfig-override=/dev/null",
        join(CLI_ROOT, "src", "index.ts"),
      ]
  const command = [
    ...program,
    "--skip-quota",
    "--formatter",
    "cat",
    "--session-id",
    sid,
    ...(options.args ?? []),
  ]

  let out = ""
  const chunks: { offset: number; at: number }[] = []
  const screen = new FakeTerminal({ cols: 100, rows: 30 })
  const decoder = new TextDecoder()
  const closed = Promise.withResolvers<void>()
  let probed = false
  let answered = false
  const receive = (data: Uint8Array): void => {
    const text = decoder.decode(data, { stream: true })
    chunks.push({ offset: out.length, at: Date.now() })
    out += text
    screen.feed(text)
    if (!probed && out.includes(PROBE)) {
      probed = true
      answerProbe()
    }
  }
  const proc =
    options.pipe === undefined
      ? Bun.spawn(command, {
          cwd: project,
          env,
          terminal: {
            cols: 100,
            rows: 30,
            data: (_terminal, data) => receive(data),
            exit: () => closed.resolve(),
          },
        })
      : Bun.spawn(command, {
          cwd: project,
          env,
          stdin: new Blob([options.pipe]),
          stdout: "pipe",
          stderr: "pipe",
        })
  const hasEnded = (): boolean => proc.exitCode !== null || proc.signalCode !== null
  const type = (text: string): void => void proc.terminal?.write(text)

  function answerProbe(): void {
    const terminal = options.terminal ?? "status"
    if (terminal === "silent") return
    const reply = `${terminal === "bar" ? "" : STATUS_REPLY}${NAME_REPLY}${FENCE_REPLY}`
    const send = (): void => {
      if (hasEnded()) return
      type(reply)
      answered = true
    }
    if (terminal === "late") setTimeout(send, LATE_MS)
    else send()
  }
  const piped = async (stream: unknown): Promise<void> => {
    for await (const data of stream as ReadableStream<Uint8Array>) receive(data)
  }
  const pipes =
    options.pipe === undefined
      ? closed.promise
      : Promise.all([piped(proc.stdout), piped(proc.stderr)])

  const osc = (): OscLog => recordOsc(out)
  const timeOf = (offset: number): number =>
    chunks.findLast((chunk) => chunk.offset <= offset)?.at ?? Number.NaN
  const statuses = (): StatusRecord[] =>
    osc()
      .osc.filter((record) => record.code === 7501 && !record.payload.startsWith("?"))
      .map(({ payload, offset }) => ({ text: readStatus(payload), at: timeOf(offset), offset }))
  /** The text in the editor, or null if no prompt is on the screen. */
  const prompt = (): string | null => {
    const row = screen.screen().findLast((line) => line.includes("❯"))
    return row === undefined ? null : row.slice(row.indexOf("❯") + 1).trim()
  }
  const until = (what: string, probe: () => boolean, timeoutMs = 15_000): Promise<true> =>
    waitFor(probe, {
      timeoutMs,
      intervalMs: 10,
      what,
      onTimeout: () =>
        `statuses: ${JSON.stringify(statuses().map((s) => s.text))}\n` +
        `exit: ${proc.exitCode}\nlast bytes: ${JSON.stringify(out.slice(-1_500))}`,
    })

  const run = {
    home,
    sid,
    rex,
    proc,
    out: () => out,
    osc,
    statuses,
    timeOf,
    prompt,
    until,
    type,
    /** The requests to the fake model. */
    requests: (): FixtureRequest[] =>
      readLines(requestLog).map((line) => JSON.parse(line) as FixtureRequest),
    /** The text on the screen and above it. */
    text: () => screen.fullText(),
    /** True when the terminal sent its answer to the probe. */
    answered: () => answered,
    /** Wait for an empty prompt. */
    ready: () => until("the prompt", () => prompt() === ""),
    /** Type one prompt and submit it. */
    async submit(text: string): Promise<void> {
      type(text)
      await until(`the typed text ${text}`, () => prompt() === text)
      type("\r")
    },
    /** Wait until the last status record has this text. */
    status: (text: string, timeoutMs?: number) =>
      until(`the status "${text}"`, () => statuses().at(-1)?.text === text, timeoutMs),
    /** Ctrl+C two times. Gives the exit code. */
    async quit(): Promise<number | null> {
      type("\x03")
      await until("the quit question", () => out.includes("Quit?"))
      type("\x03")
      return run.end()
    },
    /** Wait for the end of the process and of its output. Gives the exit code. */
    async end(): Promise<number | null> {
      await until("the end of the process", hasEnded)
      await Promise.race([pipes, Bun.sleep(500)])
      proc.terminal?.close()
      return proc.exitCode
    },
    check(): void {
      const sessions = (agent: string): string[] => {
        const dir = join(agent, "sessions")
        return existsSync(dir) ? readdirSync(dir).filter((name) => name.includes(sid)) : []
      }
      if (sessions(REAL_AGENT_HOME).length > 0) throw new Error("the run used the real agent home")
      // The model got a request, so the session has a file.
      if (run.requests().length > 0 && sessions(agentHome).length === 0) {
        throw new Error("the run has no session file in the temp home")
      }
      const secret = process.env.OSC7577_TOKEN
      // Do not show the value.
      if (secret && out.includes(secret)) throw new Error("a secret is in the output")
    },
    async stop(): Promise<void> {
      if (!hasEnded()) proc.kill("SIGKILL")
      await proc.exited
      proc.terminal?.close()
      cleanup()
    },
  }
  running.add(run)
  return run
}

/** One run of the CLI. */
export type CliRun = ReturnType<typeof startCli>
