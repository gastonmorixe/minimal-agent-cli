/**
 * The Read records of a session cannot be read (fault S3): the store must stay
 * on, and the user must see one warning, on the normal start and on host resume.
 *
 * @module startup/file-tracking-boot.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { getDiagnosticBus } from "@minimal-agent/core/host/diagnostics"
import type { BuildAgentCoreDeps } from "@minimal-agent/core/host-kit/build-agent-core"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { openFileTracking } from "./file-tracking-boot.ts"
import { prepareHostResume } from "./host-resume.ts"
import { bootSessionStores } from "./session-store-boot.ts"

const SID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"
let home = ""
let sessions = ""
let records = ""
let savedHome: string | undefined
let rows: string[] = []
const output = { write: (s: string) => rows.push(stripAnsi(s)) }

beforeEach(() => {
  const tmp = join(import.meta.dir, "..", "..", "tmp")
  mkdirSync(tmp, { recursive: true })
  home = mkdtempSync(join(tmp, "file-tracking-boot-"))
  sessions = join(home, "sessions")
  records = join(sessions, `${SID}.files.jsonl`)
  mkdirSync(sessions)
  savedHome = process.env.MINIMAL_AGENT_HOME
  process.env.MINIMAL_AGENT_HOME = home
  rows = []
})

afterEach(() => {
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  if (existsSync(records)) chmodSync(records, 0o700)
  rmSync(home, { recursive: true, force: true })
})

const trackingRows = () => rows.filter((row) => row.includes("warn file-tracking"))

function expectOneWarning(code: string): void {
  expect(trackingRows()).toHaveLength(1)
  expect(trackingRows()[0]).toContain(code)
  expect(trackingRows()[0]).toContain(records)
  expect(trackingRows()[0]?.trimEnd()).not.toContain("\n")
}

describe("a records file that cannot be read", () => {
  it("normal start: the store is on and empty, with one warning", async () => {
    // A folder at the session path: no session store opens, so no exit handlers stay.
    mkdirSync(join(sessions, `${SID}.jsonl`))
    mkdirSync(records)
    const { store, fileTrackingStore } = await bootSessionStores({
      sid: SID,
      resumeSid: SID,
      resumeSameSid: true,
      selectedModel: "m",
      providerId: "p",
      systemHash: "",
      toolsHash: "",
      output,
    })
    expect(store).toBeNull()
    expect(fileTrackingStore?.current()).toEqual([])
    expectOneWarning("EISDIR")
  })

  it.skipIf(process.getuid?.() === 0)("host resume: the same, with no read access", () => {
    SessionStore.open({
      sid: SID,
      dir: sessions,
      model: "m",
      cwd: process.cwd(),
      systemHash: "",
      toolsHash: "",
      agentVersion: "test",
    })
    writeFileSync(records, "")
    chmodSync(records, 0o000)
    const base = { model: "m", loader: null, modeManager: null } as unknown as BuildAgentCoreDeps
    const { deps } = prepareHostResume(SID, base, sessions, output)
    expect(deps.fileTrackingStore?.current()).toEqual([])
    expectOneWarning("EACCES")
  })

  it.skipIf(process.getuid?.() === 0)(
    "no access to the folder: the boot and two failed saves give one warning in total",
    async () => {
      let saveWarnings = 0
      const off = getDiagnosticBus().on(
        (event) => event.source.startsWith("file-tracking"),
        () => saveWarnings++,
      )
      chmodSync(sessions, 0o000)
      try {
        const { store, fileTrackingStore } = await bootSessionStores({
          sid: SID,
          resumeSid: SID,
          resumeSameSid: true,
          selectedModel: "m",
          providerId: "p",
          systemHash: "",
          toolsHash: "",
          output,
        })
        // No session store opens, so no exit handlers stay.
        expect(store).toBeNull()
        for (const path of ["x", "y"]) {
          fileTrackingStore.trackObserved(path, null)
          expect(fileTrackingStore.lookup(path)?.confirmedAbsent).toBe(true)
        }
      } finally {
        chmodSync(sessions, 0o700)
        off()
      }
      expectOneWarning("EACCES")
      expect(saveWarnings).toBe(0)
    },
  )

  it("a new session with no records file gives no warning", () => {
    expect(openFileTracking(SID, join(home, "new", "sessions"), output).openError).toBeUndefined()
    expect(rows).toEqual([])
  })

  it("a fork of a session with no records file gives no warning", () => {
    const source = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a"
    expect(openFileTracking(SID, sessions, output, source).path).toBe(records)
    expect(rows).toEqual([])
  })

  it("a good records file gives no warning", () => {
    expect(openFileTracking(SID, sessions, output).path).toBe(records)
    expect(rows).toEqual([])
  })
})

it("a store that cannot be made becomes a memory-only store, with one warning", () => {
  const store = openFileTracking("un/safe", sessions, output)
  expect(store.path).toBe("")
  expect(store.trackObserved("x", null).confirmedAbsent).toBe(true)
  expect(trackingRows()).toHaveLength(1)
  expect(trackingRows()[0]).toContain("unsafe session id")
})
