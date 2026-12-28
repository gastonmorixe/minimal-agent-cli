/**
 * The saved form of the argv in a real session index: `SessionStore.open` and
 * `SessionStore.fork` write it, and the lineage backfill reads it. Temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { backfillLineage } from "@minimal-agent/core/host/session-index"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"

import { redactArgv } from "./redact-argv.ts"

const LEAD = "aaaaaaaa-0000-4000-8000-000000000001"
const KID = "bbbbbbbb-0000-4000-8000-000000000001"
const FORK = "cccccccc-0000-4000-8000-000000000001"
const TASK = `secret task ${"x".repeat(5000)}`

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ma-cli-argv-index-"))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const base = { model: "m", cwd: "/p", systemHash: "", toolsHash: "", agentVersion: "t" }

function open(sid: string, args: readonly string[]): void {
  const argv = redactArgv(["bun", "ma", ...args])
  SessionStore.open({ ...base, sid, dir, lineage: null, argv })
}

const index = (): string => readFileSync(join(dir, "index.jsonl"), "utf-8")

describe("the argv in the session index", () => {
  test("open and fork save the length of a long prompt, in each form", () => {
    const forms = [["--prompt", TASK], [`--prompt=${TASK}`], ["-p", TASK], [TASK]]
    for (const [i, form] of forms.entries()) {
      open(`${LEAD.slice(0, -1)}${i + 1}`, form)
      SessionStore.fork({
        ...base,
        srcSid: LEAD,
        dstSid: `${FORK.slice(0, -1)}${i + 1}`,
        dir,
        lineage: null,
        argv: redactArgv(["bun", "ma", ...form]),
      })
    }
    const lines = index().trim().split("\n")
    expect(lines).toHaveLength(8)
    for (const line of lines) {
      expect(line).toContain(`[${TASK.length} chars]`)
      expect(line).not.toContain("secret")
      expect(line.length).toBeLessThan(400)
    }
  })

  test("the lineage backfill finds the lead of a sub-agent from the saved form", () => {
    open(LEAD, [])
    // The real spawn argv. The profile path is longer than the cut of other tokens.
    const profile = `/${"d".repeat(300)}/${LEAD}.profile.json`
    open(KID, ["--session-id", KID, "--startup-profile", profile, "--prompt", TASK])
    const text = `Spawned sub-agent A1 (worker), running in background as session ${KID}. It works.`
    const record = { kind: "tool_result", content: [{ type: "text", text }] }
    appendFileSync(join(dir, `${LEAD}.jsonl`), `${JSON.stringify(record)}\n`)

    expect(index()).not.toContain("secret")
    const result = backfillLineage({ dir })
    expect(result.candidates).toBe(1)
    expect(result.links).toMatchObject([{ sid: KID, leadSid: LEAD, source: "transcript" }])
  })
})
