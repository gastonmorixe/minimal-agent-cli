/**
 * Large stream-json output on a slow pipe reader, at real CLI stdout.
 *
 * Measures if a large stream-json stdout loses its tail when the reader is
 * slow. Bun 1.4.x can drop queued pipe writes when process.exit runs right
 * after them. The test transport always completes, so this covers the
 * success path only. The run then ends by a natural exit (main returns, no
 * process.exit). The exit(1) paths in run-non-interactive.ts need a paused
 * or failed run after streaming, and the test transport has no knob for it.
 *
 * The payload goes in through a file. MINIMAL_AGENT_TEST_RESPONSE_FILE names
 * it. Linux caps one env string at 128 KiB (MAX_ARG_STRLEN), so an env value
 * fails at spawn with E2BIG. The largest case uses U+0001 and U+0002
 * control bytes, which JSON writes as 6 bytes each, to make a big stdout from
 * a small payload.
 *
 * @module e2e/stream-json-large-output.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { tempHomeSpawnEnv } from "../test-utils/temp-home-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

// Needs the opencode-go provider plugin from the sibling plugins repo.
const HAVE_PROVIDER = siblingPluginPresent("ma-llm-opencode-go-plugin")
// A skip must be visible in the gate output, never read as a pass.
if (!HAVE_PROVIDER) {
  console.warn("SKIP stream-json-large-output e2e: sibling ma-llm-opencode-go-plugin missing")
}

// Each size runs several times, so a lost write shows up.
const RUNS = 5
// Wait this long between reads, to make a slow pipe reader.
const READ_DELAY_MS = 5

const CORE_ROOT = join(import.meta.dir, "..", "..")
const TMP_ROOT = join(CORE_ROOT, "tmp")
mkdirSync(TMP_ROOT, { recursive: true })
const HOME_DIR = mkdtempSync(join(TMP_ROOT, "e2e-stream-json-large-"))

afterAll(() => {
  rmSync(HOME_DIR, { recursive: true, force: true })
})

/** Read the whole stream slowly: sleep between reads. */
async function readSlow(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return ""
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let out = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
    await Bun.sleep(READ_DELAY_MS)
  }
  return out + decoder.decode()
}

async function runCli(payload: string) {
  const payloadFile = join(HOME_DIR, "payload.txt")
  writeFileSync(payloadFile, payload)
  const p = Bun.spawn(
    [
      "bun",
      "run",
      "src/index.ts",
      "--skip-quota",
      "--output-format",
      "stream-json",
      "--prompt",
      "go",
    ],
    {
      cwd: CORE_ROOT,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60000,
      env: {
        ...cleanSpawnEnv(),
        ...tempHomeSpawnEnv(),
        NODE_ENV: "test",
        MINIMAL_AGENT_TEST_AUTH: "1",
        MINIMAL_AGENT_TRANSPORT: "test",
        MINIMAL_AGENT_TEST_RESPONSE_FILE: payloadFile,
        MINIMAL_AGENT_PROVIDER: "opencode-go",
        MINIMAL_AGENT_MODEL: "qwen3.7-plus",
        HOME: HOME_DIR,
        MINIMAL_AGENT_HOME: join(HOME_DIR, ".minimal-agent"),
      },
    },
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    readSlow(p.stdout),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

/** One measured run: what came out, and how it was lost if it was lost. */
type RunReport = {
  exitCode: number
  stdoutBytes: number
  badLines: number
  lastType: string | null
  /** Type of the line before the last one. */
  prevType: string | null
  deltaChars: number
  completedChars: number
}

function measure(exitCode: number, stdout: string): RunReport {
  let badLines = 0
  let lastType: string | null = null
  let prevType: string | null = null
  let deltaChars = 0
  let completedChars = 0
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      badLines++
      prevType = lastType
      lastType = "<unparsable>"
      continue
    }
    prevType = lastType
    lastType = typeof obj.type === "string" ? obj.type : null
    if (obj.type === "text_delta" && typeof obj.text === "string") deltaChars += obj.text.length
    if (obj.type === "item_completed" && obj.itemType === "text" && typeof obj.text === "string") {
      completedChars += obj.text.length
    }
  }
  return {
    exitCode,
    stdoutBytes: stdout.length,
    badLines,
    lastType,
    prevType,
    deltaChars,
    completedChars,
  }
}

/**
 * A text of `size` characters from two characters, with no loop in it. The
 * output guard of core stops a reply that repeats one unit without end, so
 * `"a".repeat(size)` never gets to stdout. This is the Thue-Morse sequence: it
 * has no unit that comes three times in a row, at any size.
 */
function textWithNoLoop(size: number, zero: string, one: string): string {
  const odd = new Uint8Array(size)
  for (let i = 1; i < size; i++) odd[i] = (odd[i >> 1] ?? 0) ^ (i & 1)
  return Array.from(odd, (bit) => (bit === 1 ? one : zero)).join("")
}

const CASES: Array<{ name: string; payload: string }> = [
  { name: "70 KB ascii", payload: textWithNoLoop(70 * 1024, "a", "b") },
  // About 1.8 MB of stdout (text twice).
  { name: "900 KB ascii", payload: textWithNoLoop(900 * 1000, "a", "b") },
  // JSON writes \x01 as \u0001 and \x02 as \u0002, so about 8.4 MB of stdout.
  {
    name: "700 KB \\x01 and \\x02 (about 8 MB stdout)",
    payload: textWithNoLoop(700 * 1000, "\x01", "\x02"),
  },
]

describe.skipIf(!HAVE_PROVIDER)("stream-json large output on a slow reader", () => {
  for (const c of CASES) {
    it(
      `${c.name}: every line JSON, run_finished then result last, full text, ${RUNS} runs`,
      async () => {
        const reports: RunReport[] = []
        for (let i = 0; i < RUNS; i++) {
          const { exitCode, stdout } = await runCli(c.payload)
          reports.push(measure(exitCode, stdout))
        }
        const lossy = reports.filter(
          (r) =>
            r.badLines > 0 ||
            r.prevType !== "run_finished" ||
            r.lastType !== "result" ||
            r.deltaChars !== c.payload.length ||
            r.completedChars !== c.payload.length,
        )
        // Print the raw counts, so the measure is in the test output.
        console.warn(`MEASURE ${c.name}: loss ${lossy.length}/${RUNS} ${JSON.stringify(reports)}`)
        for (const r of reports) {
          expect(r.exitCode).toBe(0)
          expect(r.badLines).toBe(0)
          // SPEC-ONESHOT R11: the final result line follows run_finished.
          expect(r.prevType).toBe("run_finished")
          expect(r.lastType).toBe("result")
          expect(r.deltaChars).toBe(c.payload.length)
          expect(r.completedChars).toBe(c.payload.length)
        }
      },
      RUNS * 65000,
    )
  }
})
