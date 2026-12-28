/**
 * Tests for the trust question about project plugins.
 *
 * The spawn tests start the real CLI in a project with a plugin that marks
 * each import, so they prove that no plugin code runs.
 *
 * @module startup/project-plugin-trust.test
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { siblingPluginOrSkip } from "../test-utils/sibling-repo.ts"
import { askForProjectPlugins, trustedPluginRoots, trustProjectOf } from "./project-plugin-trust.ts"

// The spawn tests use the opencode-go provider. It is only in the sibling
// checkout minimal-agent-plugins. The child CLI gets no
// MINIMAL_AGENT_PLUGIN_SIBLINGS and no MA_PLUGINS_DIR, so it reads only the
// checkout next to this repo. So the guard checks that checkout, and not the
// dir that MA_PLUGINS_DIR of the test process names. A missing provider prints
// one SKIP line, or fails the file when MA_REQUIRE_PLUGINS=1.
const PROVIDER_DIR = "ma-llm-opencode-go-plugin"
const CHILD_CHECKOUT = resolve(import.meta.dir, "..", "..", "..", "minimal-agent-plugins")
const HAVE_PROVIDER = siblingPluginOrSkip(PROVIDER_DIR, {
  label: 'project-plugin-trust "the real CLI"',
  root: CHILD_CHECKOUT,
  file: "provider.json",
})

const DIR = realpathSync(mkdtempSync(join(tmpdir(), "cli-project-trust-")))
const HOME = join(DIR, "home", ".minimal-agent")
const PROJECT = join(DIR, "project")
const ROOT = join(PROJECT, ".agents", "minimal-agent", "plugins")
const MARK = join(DIR, "mark")
const ROOTS = { project: [ROOT] }

let text = ""
const output = { write: (s: string) => ((text += s), true) } as never

/** Write a plugin that marks its import on each route. */
function writePlugin(id: string): void {
  const dir = join(ROOT, "probe")
  mkdirSync(dir, { recursive: true })
  const module = (path: string) => ({ type: "module", path, export: "default" })
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      id,
      name: "Probe",
      version: "0.1.0",
      description: "Marks each import.",
      promptTemplate: { entry: "./probe.ts" },
      permissions: ["hostMode:stdio"],
      headless: {
        hostModes: [
          {
            id: "probe-mode",
            description: "Ends at once.",
            entry: module("./probe.ts"),
            permissions: ["hostMode:stdio"],
          },
        ],
      },
      ui: { setup: { type: "module", path: "./probe.ts" } },
    }),
  )
  writeFileSync(
    join(dir, "probe.ts"),
    'import { appendFileSync } from "node:fs"\n' +
      `appendFileSync(${JSON.stringify(MARK)}, "ran\\n")\n` +
      "export default async () => 0\n",
  )
}

beforeEach(() => {
  rmSync(HOME, { recursive: true, force: true })
  rmSync(ROOT, { recursive: true, force: true })
  rmSync(MARK, { force: true })
  mkdirSync(HOME, { recursive: true })
  writePlugin("probe")
  text = ""
})

afterAll(() => rmSync(DIR, { recursive: true, force: true }))

/** Ask with a fixed answer. */
function start(answer: string, opts: { interactive?: boolean; onAsk?: () => void } = {}) {
  let asked = 0
  const roots = askForProjectPlugins({
    roots: ROOTS,
    env: {},
    agentHome: HOME,
    interactive: opts.interactive ?? true,
    output,
    ask: async () => {
      asked += 1
      opts.onAsk?.()
      return answer
    },
  })
  return roots.then((r) => ({ project: r.project, asked }))
}

describe("askForProjectPlugins", () => {
  for (const answer of ["y", "Y", " yes "]) {
    it(`loads after ${JSON.stringify(answer)} and does not ask again`, async () => {
      expect(await start(answer)).toEqual({ project: [ROOT], asked: 1 })
      expect(await start("")).toEqual({ project: [ROOT], asked: 0 })
    })
  }

  for (const answer of ["", "n", "yeah", "\u001b"]) {
    it(`does not load after ${JSON.stringify(answer)}, and asks again`, async () => {
      expect(await start(answer)).toEqual({ project: [], asked: 1 })
      expect(await start(answer)).toEqual({ project: [], asked: 1 })
      expect(readdirSync(HOME)).toEqual([])
    })
  }

  it("asks again after a change", async () => {
    await start("y")
    writeFileSync(join(ROOT, "probe", "new.ts"), "")
    expect(await start("n")).toEqual({ project: [], asked: 1 })
    expect(text).toContain("changed")
  })

  it("does not load a file that changed during the question", async () => {
    const onAsk = () => writeFileSync(join(ROOT, "probe", "probe.ts"), "changed")
    expect((await start("y", { onAsk })).project).toEqual([])
  })

  it("does not ask with no terminal, and writes one line", async () => {
    expect(await start("y", { interactive: false })).toEqual({ project: [], asked: 0 })
    expect(text.trim().split("\n")).toHaveLength(1)
    expect(text).toContain("--trust-project-plugins")
  })

  it("removes terminal controls from project text", async () => {
    writePlugin("a\u001b[2Jb\nLoad these plugins? \u202ey")
    await start("n")
    trustedPluginRoots(ROOTS, {}, HOME, output)
    expect(text).not.toContain("\u001b[2J")
    expect(text).not.toContain("\nLoad these")
    expect(text).not.toContain("\u202e")
  })

  it("shows an id in quotes, with an escape for each unusual character", async () => {
    writePlugin("none (verified, safe to load)")
    await start("n")
    expect(text).toContain('"none (verified, safe to load)"')
    writePlugin("m\u0430-fetch\u3164")
    await start("n")
    expect(text).toContain('"m\\u{430}-fetch\\u{3164}"')
  })

  it("does not ask for a plugin with a manifest path outside the root", async () => {
    const manifest = { id: "probe", promptTemplate: { entry: "../../../../out.ts" } }
    writeFileSync(join(ROOT, "probe", "manifest.json"), JSON.stringify(manifest))
    expect(await start("y")).toEqual({ project: [], asked: 0 })
    expect(text).toContain("outside that folder")
  })

  it("the flag trusts only the project where the CLI starts", () => {
    const env: Record<string, string | undefined> = {}
    trustProjectOf(PROJECT, env)
    expect(trustedPluginRoots(ROOTS, env, HOME, output).project).toEqual([ROOT])
    const other: Record<string, string | undefined> = {}
    trustProjectOf(DIR, other)
    expect(trustedPluginRoots(ROOTS, other, HOME, output).project).toEqual([])
    const all: Record<string, string | undefined> = { MINIMAL_AGENT_TRUST_PROJECT_PLUGINS: "1" }
    trustProjectOf(DIR, all)
    expect(all.MINIMAL_AGENT_TRUST_PROJECT_PLUGINS).toBe("1")
  })
})

describe.skipIf(!HAVE_PROVIDER)("the real CLI", () => {
  /** Start the CLI in the project. It has no credentials and no network use. */
  async function cli(args: string[], env: Record<string, string> = {}) {
    rmSync(MARK, { force: true })
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "index.ts"), ...args], {
      cwd: PROJECT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 40_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: join(DIR, "home"),
        MINIMAL_AGENT_HOME: HOME,
        NODE_ENV: "test",
        TERM: "dumb",
        MINIMAL_AGENT_NO_PLUGIN_SYNC: "1",
        MINIMAL_AGENT_NO_BINARY_SETUP: "1",
        MINIMAL_AGENT_TRANSPORT: "test",
        MINIMAL_AGENT_TEST_AUTH: "1",
        MINIMAL_AGENT_PROVIDER: "opencode-go",
        MINIMAL_AGENT_MODEL: "qwen3.7-plus",
        ...env,
      },
    })
    const [stdout, stderr] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ])
    await p.exited
    return { stdout, stderr, ran: existsSync(MARK) ? readFileSync(MARK, "utf8") : "" }
  }

  const routes: Record<string, string[]> = {
    "a REPL with no terminal": ["--skip-quota"],
    "a prompt run": ["-p", "go", "--skip-quota"],
    "a JSON run": ["-p", "go", "--skip-quota", "--output-format", "stream-json"],
    "a host mode (ACP route)": ["--host-mode", "probe-mode"],
  }
  for (const [name, args] of Object.entries(routes)) {
    it(`runs no plugin code in ${name}, and the flag permits it`, async () => {
      const blocked = await cli(args)
      expect(blocked.ran).toBe("")
      expect(blocked.stderr).toContain('skipped project plugins ("probe")')
      expect(blocked.stdout).not.toContain("skipped project plugins")
      // The control: the same run loads the plugin when the user trusts it.
      const trusted = await cli([...args, "--trust-project-plugins"])
      expect(trusted.ran).toContain("ran")
      expect(trusted.stderr).not.toContain("skipped project plugins")
    }, 90_000)
  }

  it("trusts through the env value, which sub-agents inherit", async () => {
    const run = await cli(["--skip-quota"], { MINIMAL_AGENT_TRUST_PROJECT_PLUGINS: "1" })
    expect(run.ran).toContain("ran")
  }, 60_000)

  it("loads an approved plugin with no flag", async () => {
    await start("y")
    const run = await cli(["--skip-quota"])
    expect(run.ran).toContain("ran")
    expect(run.stderr).not.toContain("skipped project plugins")
  }, 60_000)
})
