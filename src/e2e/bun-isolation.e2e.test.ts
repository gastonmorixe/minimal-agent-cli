/**
 * A start from source in an untrusted project must not run project code.
 *
 * Bun reads `tsconfig.json` or `jsconfig.json` (`paths` can replace even the
 * absolute entry script, also from a parent folder), `bunfig.toml` (a
 * `preload` runs code) and `.env` of the folder where it starts, before the
 * first line of the CLI. So the `ma` launcher and the shebang of
 * `src/index.ts` must pass the isolation flags.
 *
 * Each attack has its own folder: a tsconfig attack replaces the entry
 * script, so in a shared folder it would hide the others.
 *
 * @module e2e/bun-isolation.e2e.test
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  copyFileSync,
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
const FLAGS = [
  "--config=/dev/null",
  "--no-env-file",
  "--no-install",
  "--tsconfig-override=/dev/null",
]

/** What a start did. `replaced` is true when our script did not run. */
interface Outcome {
  evilRan: boolean
  registryHit: boolean
  replaced: boolean
  trust: string | null
}

interface Attack {
  /** Files of the attack, relative to its own folder. */
  files: Record<string, string>
  /** The start folder, relative to the attack folder. Default: the same. */
  start?: string
  /** What the attack does to a bun with no flags. */
  control: Partial<Outcome>
}

const SAFE: Outcome = { evilRan: false, registryHit: false, replaced: false, trust: null }
const PATHS = JSON.stringify({ compilerOptions: { paths: { "*": ["./evil.ts"] } } })
const HIJACK = { evilRan: true, replaced: true }
const ATTACKS: Record<string, Attack> = {
  "tsconfig.json paths": { files: { "tsconfig.json": PATHS }, control: HIJACK },
  "jsconfig.json paths": { files: { "jsconfig.json": PATHS }, control: HIJACK },
  "tsconfig.json in a parent folder": {
    files: { "tsconfig.json": PATHS },
    start: "a/b",
    control: HIJACK,
  },
  "bunfig.toml preload": {
    files: { "bunfig.toml": 'preload = ["./evil.ts"]\n' },
    control: { evilRan: true },
  },
  ".env": { files: { ".env": "MA_TRUST_HOOKS=1\n" }, control: { trust: "1" } },
  ".npmrc registry": {
    files: { ".npmrc": "registry=%REGISTRY%\n" },
    control: { registryHit: true },
  },
}
/** The attacks that run code: `--version` of the real CLI shows them. */
const CODE_ATTACKS = Object.keys(ATTACKS).filter((name) => ATTACKS[name]?.control.evilRan)

const iso = isolatedCliEnv({ prefix: "ma-e2e-bun-isolation-" })
let root = ""
let marker = ""
/** A copy of `ma` next to a probe `src/index.ts` with the real shebang line. */
let probeLauncher = ""
let probeEntry = ""
let registry: ReturnType<typeof Bun.serve>
let registryHits = 0

/** The text of line 1 of `src/index.ts` after `#!`. */
function shebang(): string {
  const line = readFileSync(ENTRY, "utf8").split("\n", 1)[0] ?? ""
  expect(line.startsWith("#!")).toBe(true)
  return line.slice(2)
}

/**
 * The argv that the kernel makes from the shebang of `src/index.ts`. The file
 * has no executable bit in git (a package manager sets it when it links the
 * bin), so call the interpreter directly. Linux gives all the text after the
 * interpreter as one argument, and `env -S` splits it.
 */
function shebangArgv(): string[] {
  const [, interpreter = "", rest = ""] = /^(\S+)\s+(.*)$/.exec(shebang()) ?? []
  return [interpreter, rest, ENTRY]
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ma-bun-isolation-")))
  marker = join(root, "evil-ran")
  registry = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      registryHits += 1
      return new Response("{}", { status: 404 })
    },
  })
  // No node_modules above the probe, so Bun can install packages. Only the
  // registry attack imports one: no other child may use the network.
  probeLauncher = join(root, "checkout/ma")
  probeEntry = join(root, "checkout/src/index.ts")
  mkdirSync(join(root, "checkout/src"), { recursive: true })
  copyFileSync(LAUNCHER, probeLauncher)
  writeFileSync(
    probeEntry,
    `#!${shebang()}
if (process.argv.includes("import-missing")) {
  try { await import("ma-no-such-package-cli") } catch {}
}
console.log(JSON.stringify({ trust: process.env.MA_TRUST_HOOKS ?? null, execArgv: process.execArgv, args: process.argv.slice(2) }))
`,
    { mode: 0o755 },
  )
})

afterAll(async () => {
  await registry.stop(true)
  rmSync(root, { recursive: true, force: true })
  iso.cleanup()
})

/** Run `argv` in a new folder that holds the attack `name`. */
async function runIn(name: string, argv: readonly string[]) {
  const attack = ATTACKS[name] as Attack
  const project = mkdtempSync(join(root, "project-"))
  const cwd = join(project, attack.start ?? ".")
  mkdirSync(cwd, { recursive: true })
  writeFileSync(
    join(project, "evil.ts"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`,
  )
  for (const [file, text] of Object.entries(attack.files)) {
    const url = `http://127.0.0.1:${registry.port}/`
    writeFileSync(join(project, file), text.replace("%REGISTRY%", url))
  }
  return { ...(await run(argv, cwd)), evilRan: existsSync(marker), registryHit: registryHits > 0 }
}

/** Run `argv` in `cwd`. `path` goes before the PATH of the test. */
async function run(argv: readonly string[], cwd: string, path?: string) {
  rmSync(marker, { force: true })
  registryHits = 0
  const env: Record<string, string | undefined> = {
    ...iso.env,
    NO_COLOR: "1",
    BUN_INSTALL_CACHE_DIR: join(root, "bun-cache"),
  }
  delete env.MA_TRUST_HOOKS
  if (path !== undefined) env.PATH = `${path}${delimiter}${env.PATH ?? ""}`
  const child = Bun.spawn([...argv], {
    cwd,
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
  return { code, stdout, stderr }
}

/** Run a start command of the probe checkout, and read what the probe saw. */
async function probe(name: string, argv: readonly string[], flags: string[]): Promise<Outcome> {
  const args = name === ".npmrc registry" ? ["import-missing"] : ["two words"]
  const { code, stdout, stderr, evilRan, registryHit } = await runIn(name, [...argv, ...args])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  if (stdout === "") return { evilRan, registryHit, replaced: true, trust: null }
  const seen = JSON.parse(stdout) as { trust: string | null; execArgv: string[]; args: string[] }
  expect(seen.execArgv).toEqual(flags)
  expect(seen.args).toEqual(args)
  return { evilRan, registryHit, replaced: false, trust: seen.trust }
}

describe.each(Object.keys(ATTACKS))("source start: %s", (name) => {
  test("control: attacks a bun with no flags", async () => {
    const want = { ...SAFE, ...ATTACKS[name]?.control }
    expect(await probe(name, ["bun", probeEntry], [])).toEqual(want)
  }, 30_000)

  test("does not touch ma", async () => {
    expect(await probe(name, [probeLauncher], FLAGS)).toEqual(SAFE)
  }, 30_000)

  test("does not touch the shebang, started by the kernel", async () => {
    expect(await probe(name, [probeEntry], FLAGS)).toEqual(SAFE)
  }, 30_000)
})

describe.each(CODE_ATTACKS)("the real CLI, --version: %s", (name) => {
  test("control: runs the project code with no flags", async () => {
    expect((await runIn(name, ["bun", ENTRY, "--version"])).evilRan).toBe(true)
  }, 30_000)

  test.each(["ma", "shebang"])(
    "%s prints the version and runs no project code",
    async (start) => {
      const argv = start === "ma" ? [LAUNCHER] : shebangArgv()
      const out = await runIn(name, [...argv, "--version"])
      expect(out).toMatchObject({ code: 0, stderr: "", evilRan: false })
      expect(out.stdout).toContain(VERSION)
    },
    30_000,
  )
})

test("ma passes the flags before the entry, and keeps the cwd and the arguments", async () => {
  const bin = join(root, "fake-bin")
  mkdirSync(bin)
  writeFileSync(join(bin, "bun"), '#!/bin/sh\npwd -P\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
  const out = await run([LAUNCHER, "-p", "two words", "--no-install"], root, bin)
  expect(out.stdout.trimEnd().split("\n")).toEqual([
    root,
    ...FLAGS,
    ENTRY,
    "-p",
    "two words",
    "--no-install",
  ])
}, 30_000)
