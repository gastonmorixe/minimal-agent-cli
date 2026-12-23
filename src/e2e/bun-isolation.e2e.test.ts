/**
 * A start from source in an untrusted project must not run project code.
 *
 * Bun reads `bunfig.toml` (a `preload` runs code) and `.env` from the folder
 * where it starts, before the first line of the CLI. So the `ma` launcher and
 * the shebang of `src/index.ts` must pass the isolation flags. Each test
 * starts a real child in a hostile temp folder.
 *
 * @module e2e/bun-isolation.e2e.test
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"

const CLI_ROOT = resolve(import.meta.dir, "..", "..")
const ENTRY = join(CLI_ROOT, "src/index.ts")
const LAUNCHER = join(CLI_ROOT, "ma")
const VERSION = (
  JSON.parse(readFileSync(join(CLI_ROOT, "package.json"), "utf8")) as { version: string }
).version

/** Literal on purpose: the launcher and the shebang cannot import a constant. */
const FLAGS = ["--config=/dev/null", "--no-env-file", "--no-install"]

const iso = isolatedCliEnv({ prefix: "ma-e2e-bun-isolation-" })
let root = ""
let project = ""
let marker = ""

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ma-bun-isolation-")))
  project = join(root, "project")
  marker = join(root, "preload-ran")
  mkdirSync(project)
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./evil.ts"]\n')
  writeFileSync(
    join(project, "evil.ts"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`,
  )
  writeFileSync(join(project, ".env"), "MA_TRUST_HOOKS=1\n")
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  iso.cleanup()
})

/** Run `argv` in the hostile folder. `path` goes before the PATH of the test. */
async function runInProject(argv: readonly string[], path?: string) {
  rmSync(marker, { force: true })
  const env: Record<string, string | undefined> = { ...iso.env, NO_COLOR: "1" }
  delete env.MA_TRUST_HOOKS
  if (path !== undefined) env.PATH = `${path}${delimiter}${env.PATH ?? ""}`
  const child = Bun.spawn([...argv], {
    cwd: project,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
    env: { ...env, MINIMAL_AGENT_HOME: iso.agentHome },
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr, preloadRan: existsSync(marker) }
}

/** The text of line 1 of `src/index.ts` after `#!`. */
function shebang(): string {
  const line = readFileSync(ENTRY, "utf8").split("\n", 1)[0] ?? ""
  expect(line.startsWith("#!")).toBe(true)
  return line.slice(2)
}

describe("source start in a hostile folder", () => {
  test("control: bun with no flags runs the preload", async () => {
    const run = await runInProject(["bun", ENTRY, "--version"])
    expect(run.preloadRan).toBe(true)
  }, 30_000)

  test("ma --version does not run the preload", async () => {
    const run = await runInProject([LAUNCHER, "--version"])
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(run.stdout).toContain(VERSION)
    expect(run.preloadRan).toBe(false)
  }, 30_000)

  test("ma passes the flags before the entry, and keeps the cwd and the arguments", async () => {
    const bin = join(root, "fake-bin")
    mkdirSync(bin)
    writeFileSync(join(bin, "bun"), '#!/bin/sh\npwd -P\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    const run = await runInProject([LAUNCHER, "-p", "two words", "--no-install"], bin)
    expect(run.stdout.trimEnd().split("\n")).toEqual([
      project,
      ...FLAGS,
      ENTRY,
      "-p",
      "two words",
      "--no-install",
    ])
  }, 30_000)

  test("the shebang of src/index.ts does not run the preload", async () => {
    // Linux gives all the text after the interpreter as one argument. The git
    // mode of the file is not executable (a package manager sets it when it
    // links the bin), so call the interpreter as the kernel does.
    const [, interpreter = "", rest = ""] = /^(\S+)\s+(.*)$/.exec(shebang()) ?? []
    const run = await runInProject([interpreter, rest, ENTRY, "--version"])
    expect(run.stderr).toBe("")
    expect(run.code).toBe(0)
    expect(run.stdout).toContain(VERSION)
    expect(run.preloadRan).toBe(false)
  }, 30_000)

  test("the kernel accepts that shebang line, and .env is not read", async () => {
    const script = join(root, "shebang-probe.ts")
    writeFileSync(
      script,
      `#!${shebang()}\nconsole.log(JSON.stringify([process.env.MA_TRUST_HOOKS ?? null, process.execArgv, process.argv.slice(2)]))\n`,
      { mode: 0o755 },
    )
    const run = await runInProject([script, "a b"])
    expect(run.stderr).toBe("")
    expect(run.preloadRan).toBe(false)
    expect(JSON.parse(run.stdout)).toEqual([null, FLAGS, ["a b"]])
  }, 30_000)
})
