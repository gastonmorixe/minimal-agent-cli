/**
 * Each run mode of the real CLI must give the Read records to the file tools.
 * With no store, Edit and Write make no check, and Write replaces a file that
 * the model never read.
 *
 * A scripted model (`fixtures/ma-llm-file-tools-fixture-plugin`) calls Edit and
 * Write on files that it did not read, then reads them and makes the same calls
 * again. The REPL and the text output share one session wiring
 * (`interactive-session.ts`). The JSON formats and host mode have their own.
 *
 * The same model makes each save of the records fail: one line on stderr in the
 * JSON formats, and no line in host mode, where stderr is for the client.
 *
 * All plugins come from this repo, so no test can skip.
 *
 * @module e2e/file-tracking-wiring.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
mkdirSync(join(CLI_ROOT, "tmp"), { recursive: true })
const HOME_DIR = mkdtempSync(join(CLI_ROOT, "tmp", "e2e-tracking-wiring-"))
const SESSIONS = join(HOME_DIR, ".minimal-agent", "sessions")
const PLUGINS = join(HOME_DIR, "plugins")
const HOST_MODE = join(PLUGINS, "ma-host-run-plugin")
mkdirSync(HOST_MODE, { recursive: true })
for (const dir of [
  "src/e2e/fixtures/ma-llm-file-tools-fixture-plugin",
  "src/startup/fixtures/plugins/ma-text-stub-fixture-plugin",
]) {
  symlinkSync(join(CLI_ROOT, dir), join(PLUGINS, dir.slice(dir.lastIndexOf("/") + 1)))
}
writeFileSync(
  join(HOST_MODE, "manifest.json"),
  JSON.stringify({
    id: "host-run",
    name: "Host run",
    version: "0.1.0",
    description: "Test plugin: one run in host mode.",
    permissions: ["hostMode:stdio"],
    headless: {
      hostModes: [
        {
          id: "host-run",
          description: "One run, in a new or a saved session.",
          entry: { type: "module", path: "./host-mode.ts", export: "default" },
          permissions: ["hostMode:stdio"],
        },
      ],
    },
  }),
)
writeFileSync(
  join(HOST_MODE, "host-mode.ts"),
  `export default async ({ runtime }) => {
  const saved = process.env.HOST_RUN_RESUME
  const session = saved ? await runtime.resumeSession(saved) : await runtime.openSession()
  const run = session.run("go", { emitDeltas: false, signal: new AbortController().signal })
  for await (const _ of run) {}
  await run.result
  await session.close()
  return 0
}
`,
)

afterAll(() => rmSync(HOME_DIR, { recursive: true, force: true }))

/** One request of the scripted model. */
interface Request {
  /** The last message: the result of the call before. */
  readonly last: unknown
  /** The text of each work file at that time. */
  readonly files: Record<string, string>
}

type Call = [tool: string, file: string, input?: object]

interface RunOptions {
  readonly args: string[]
  readonly calls: Call[]
  readonly stdin?: string
  /** The session id that host mode resumes. */
  readonly resume?: string
  /** Make each save of the Read records fail. */
  readonly breakRecords?: boolean
}

const OLD = { "edit.txt": "old edit\n", "write.txt": "old write\n" }
let runs = 0

/** Run the CLI in a new session, with new work files. */
async function runCli({ args, calls, stdin, resume, breakRecords }: RunOptions) {
  const id = ++runs
  const sid = `5d6e7f80-1a2b-4c3d-8e4f-${String(id).padStart(12, "0")}`
  const work = join(HOME_DIR, `work-${id}`)
  const log = join(HOME_DIR, `requests-${id}.jsonl`)
  mkdirSync(work)
  for (const [name, text] of Object.entries(OLD)) writeFileSync(join(work, name), text)
  const script = calls.map(([tool, file, input]) => [
    tool,
    { file_path: join(work, file), ...input },
  ])
  const p = Bun.spawn(
    ["bun", "src/index.ts", "--skip-quota", "--formatter", "cat", "--session-id", sid, ...args],
    {
      cwd: CLI_ROOT,
      stdin: new Blob([stdin ?? ""]),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 40_000,
      env: {
        ...cleanSpawnEnv(),
        ...tempHomeSpawnEnv(),
        NODE_ENV: "test",
        MINIMAL_AGENT_TEST_AUTH: "1",
        MINIMAL_AGENT_PROVIDER: "file-tools-fixture",
        MINIMAL_AGENT_MODEL: "file-tools-fixture-model",
        MINIMAL_AGENT_PLUGIN_SIBLINGS: PLUGINS,
        MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
        MINIMAL_AGENT_NO_LIVE_AREA: "1",
        HOME: HOME_DIR,
        MINIMAL_AGENT_HOME: join(HOME_DIR, ".minimal-agent"),
        FILE_TOOLS_SCRIPT: JSON.stringify(script),
        FILE_TOOLS_DIR: work,
        FILE_TOOLS_LOG: log,
        ...(breakRecords ? { FILE_TOOLS_BREAK: join(SESSIONS, `${sid}.files.jsonl`) } : {}),
        ...(resume ? { HOST_RUN_RESUME: resume } : {}),
      },
    },
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  const requests = existsSync(log)
    ? readFileSync(log, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Request)
    : []
  return { sid, exitCode, stdout, stderr: stripAnsi(stderr), requests }
}

type Run = Awaited<ReturnType<typeof runCli>>

const EDIT: Call = ["Edit", "edit.txt", { old_string: "old", new_string: "new" }]
const WRITE: Call = ["Write", "write.txt", { content: "new write\n" }]
const READS: Call[] = [
  ["Read", "edit.txt"],
  ["Read", "write.txt"],
]
const CALLS: Call[] = [EDIT, WRITE, ...READS, EDIT, WRITE]

/** The text stub gives the name of the text, so a refusal is `tool_text.<tool>.not_read`. */
function expectReadFirst(run: Run): void {
  expect({ exitCode: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr }).toEqual({
    exitCode: 0,
    stderr: "",
  })
  const { requests } = run
  expect(requests).toHaveLength(CALLS.length + 1)
  const edited = { ...OLD, "edit.txt": "new edit\n" }
  expect(requests.map((request) => request.files)).toEqual([
    OLD,
    OLD, // Edit with no Read
    OLD, // Write with no Read
    OLD,
    OLD,
    edited, // the same Edit after a Read
    { ...edited, "write.txt": "new write\n" }, // the same Write after a Read
  ])
  const results = requests.map((request) => JSON.stringify(request.last))
  expect(results[1]).toContain("tool_text.Edit.not_read")
  expect(results[2]).toContain("tool_text.Write.not_read")
  expect(results[5]).toContain("tool_text.Edit.edited")
  expect(results[6]).toContain("tool_text.Write.written")
}

describe("Edit and Write need a Read in each run mode", () => {
  for (const format of ["text", "json", "stream-json"]) {
    it(`-p with ${format} output`, async () => {
      expectReadFirst(await runCli({ args: ["-p", "go", "--output-format", format], calls: CALLS }))
    }, 60_000)
  }

  it("the REPL, with the prompt on stdin", async () => {
    expectReadFirst(await runCli({ args: [], calls: CALLS, stdin: "go\n" }))
  }, 60_000)

  it("host mode: a new session, then the saved one in a new process", async () => {
    const args = ["--host-mode", "host-run"]
    const first = await runCli({ args, calls: CALLS })
    expectReadFirst(first)
    const resumed = await runCli({ args, calls: CALLS, resume: first.sid })
    expectReadFirst(resumed)
  }, 90_000)
})

describe("two failed saves of the Read records", () => {
  const breakRecords = true

  for (const format of ["json", "stream-json"]) {
    it(`${format}: one line on stderr, only JSON on stdout`, async () => {
      const args = ["-p", "go", "--output-format", format]
      const run = await runCli({ args, calls: READS, breakRecords })
      expect(run.exitCode).toBe(0)
      expect(run.requests).toHaveLength(READS.length + 1)
      const lines = run.stdout.trimEnd().split("\n")
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()
      expect(run.stdout).toContain("DONE")
      const records = join(SESSIONS, `${run.sid}.files.jsonl`)
      expect(run.stderr.trimEnd().split("\n")).toEqual([
        expect.stringContaining(`Cannot save the file records of this session to ${records}`),
      ])
    }, 60_000)
  }

  it("host mode: only in the log", async () => {
    const run = await runCli({ args: ["--host-mode", "host-run"], calls: READS, breakRecords })
    expect(run.requests).toHaveLength(READS.length + 1)
    expect(run.exitCode).toBe(0)
    const log = join(HOME_DIR, ".minimal-agent", "logs", `ma-session-${run.sid}.log`)
    expect(readFileSync(log, "utf8")).toContain("Cannot save the file records")
    expect(run.stderr).not.toContain("Cannot save the file records")
  }, 60_000)
})
