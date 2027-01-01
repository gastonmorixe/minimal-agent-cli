/**
 * A resume whose Read records (`<sid>.files.jsonl`) cannot be read, at real
 * CLI stdio: one warning on stderr, and only JSON on stdout. `--resume` forks
 * the session, and `--resume-same-sid` opens the file in place.
 *
 * @module e2e/file-tracking-fault.e2e.test
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

// Needs the opencode-go provider plugin from the sibling plugins repo.
const HAVE_PROVIDER = siblingPluginPresent("ma-llm-opencode-go-plugin")
const CLI_ROOT = join(import.meta.dir, "..", "..")
const SID = "7a2d3b5f-9c4e-4d6f-8b80-2e3f4a5b6c7d"

let home = ""
let records = ""

async function runCli(args: string[]) {
  const p = Bun.spawn(["bun", "run", "src/index.ts", "--skip-quota", ...args], {
    cwd: CLI_ROOT,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20000,
    env: {
      ...cleanSpawnEnv(),
      ...tempHomeSpawnEnv(),
      NODE_ENV: "test",
      MINIMAL_AGENT_TEST_AUTH: "1",
      MINIMAL_AGENT_TRANSPORT: "test",
      MINIMAL_AGENT_TEST_RESPONSE: "PONG",
      MINIMAL_AGENT_PROVIDER: "opencode-go",
      MINIMAL_AGENT_MODEL: "qwen3.7-plus",
      HOME: home,
      MINIMAL_AGENT_HOME: join(home, ".minimal-agent"),
    },
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr: stripAnsi(stderr) }
}

// The root user can read a file with each mode.
describe.skipIf(!HAVE_PROVIDER || process.getuid?.() === 0)("unreadable Read records", () => {
  beforeAll(async () => {
    mkdirSync(join(CLI_ROOT, "tmp"), { recursive: true })
    home = mkdtempSync(join(CLI_ROOT, "tmp", "e2e-tracking-fault-"))
    records = join(home, ".minimal-agent", "sessions", `${SID}.files.jsonl`)
    const first = await runCli(["--session-id", SID, "--prompt", "hello"])
    expect(first.exitCode).toBe(0)
    expect(existsSync(records)).toBe(true)
    chmodSync(records, 0o000)
  }, 30_000)

  afterAll(() => {
    if (existsSync(records)) chmodSync(records, 0o600)
    if (home) rmSync(home, { recursive: true, force: true })
  })

  for (const [flag, format] of [
    ["--resume-same-sid", "stream-json"],
    ["--resume-same-sid", "json"],
    ["--resume", "stream-json"],
  ] as const) {
    it(`${flag} with ${format}: one warning on stderr, only JSON on stdout`, async () => {
      const run = await runCli([flag, SID, "-p", "go", "--output-format", format])
      expect(run.exitCode).toBe(0)
      const lines = run.stdout.split("\n").filter((line) => line.length > 0)
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) expect(() => JSON.parse(line)).not.toThrow()
      const warned = run.stderr.split("\n").filter((line) => line.includes("warn file-tracking"))
      expect(warned).toHaveLength(1)
      expect(warned[0]).toContain("EACCES")
      expect(warned[0]).toContain(records)
    }, 30_000)
  }
})
