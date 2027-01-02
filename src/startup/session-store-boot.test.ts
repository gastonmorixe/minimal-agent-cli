/**
 * Direct `bootSessionStores` calls on the paths that open no store (S1, tests
 * U5 and U6a). A store that opens adds `exit`, `uncaughtException` and
 * `unhandledRejection` handlers to the process, and Bun runs every test file
 * of the repo in one process. So each case here must leave `store` null, and
 * asserts that the listener counts did not change. The open paths are in
 * `resume-continue.test.ts`, in a child process.
 *
 * @module startup/session-store-boot.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { bootSessionStores, type SessionStoreBootOptions } from "./session-store-boot.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const SRC = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const DST = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
const EVENTS = ["exit", "uncaughtException", "unhandledRejection"] as const

let home = ""
let sessions = ""
let savedHome: string | undefined
let rows: string[] = []

function listenerCounts(): number[] {
  return EVENTS.map((e) => process.listenerCount(e))
}

/** A session file that opens with no error. */
function writeSession(sid: string): void {
  SessionStore.open({
    sid,
    model: "m",
    cwd: process.cwd(),
    systemHash: "",
    toolsHash: "",
    agentVersion: "test",
    dir: sessions,
  })
}

function boot(extra: Partial<SessionStoreBootOptions>) {
  return bootSessionStores({
    sid: DST,
    resumeSid: null,
    selectedModel: "m",
    providerId: "p",
    systemHash: "",
    toolsHash: "",
    output: { write: (s: string) => rows.push(s) },
    ...extra,
  })
}

beforeEach(() => {
  mkdirSync(join(CLI_ROOT, "tmp"), { recursive: true })
  home = mkdtempSync(join(CLI_ROOT, "tmp", "store-boot-"))
  sessions = join(home, "sessions")
  mkdirSync(sessions, { recursive: true })
  savedHome = process.env.MINIMAL_AGENT_HOME
  process.env.MINIMAL_AGENT_HOME = home
  rows = []
})

afterEach(() => {
  if (savedHome === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = savedHome
  rmSync(home, { recursive: true, force: true })
})

describe("bootSessionStores with no store", () => {
  it("U5: a real fork error still warns, with no storeError and no handlers", async () => {
    writeSession(SRC)
    writeSession(DST)
    const before = listenerCounts()
    const result = await boot({ sid: DST, resumeSid: SRC })
    expect(result.store).toBeNull()
    expect(result.storeError).toBeUndefined()
    const warned = rows.filter((r) => r.includes("session store unavailable"))
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain("destination already exists")
    expect(listenerCounts()).toEqual(before)
  })

  it("U6a: an in-place resume that cannot open gives storeError", async () => {
    // A directory at the session path: the file cannot be read or created.
    mkdirSync(join(sessions, `${DST}.jsonl`))
    const before = listenerCounts()
    const result = await boot({ sid: DST, resumeSid: DST, resumeSameSid: true })
    expect(result.store).toBeNull()
    expect(result.storeError).toBeDefined()
    expect(result.storeError).toContain(`${DST}.jsonl`)
    expect(rows.join("")).toContain("session store unavailable")
    expect(listenerCounts()).toEqual(before)
  })

  it("a cwd that is gone gives storeError and does not stop the startup", async () => {
    const before = listenerCounts()
    const cwd = spyOn(process, "cwd").mockImplementationOnce(() => {
      throw new Error("the cwd is gone")
    })
    try {
      const result = await boot({ sid: DST, resumeSid: DST, resumeSameSid: true })
      expect(result.store).toBeNull()
      expect(result.storeError).toBe("the cwd is gone")
      expect(listenerCounts()).toEqual(before)
    } finally {
      cwd.mockRestore()
    }
  })

  it("U6a: the same-sid guard (no resumeSameSid flag) also gives storeError", async () => {
    mkdirSync(join(sessions, `${DST}.jsonl`))
    const result = await boot({ sid: DST, resumeSid: DST })
    expect(result.store).toBeNull()
    expect(result.storeError).toContain(`${DST}.jsonl`)
  })

  it("U6a: a fork (resumeSid != sid) that cannot open gives no storeError", async () => {
    mkdirSync(join(sessions, `${DST}.jsonl`))
    writeSession(SRC)
    const before = listenerCounts()
    const result = await boot({ sid: DST, resumeSid: SRC })
    expect(result.store).toBeNull()
    expect(result.storeError).toBeUndefined()
    expect(rows.join("")).toContain("session store unavailable")
    expect(listenerCounts()).toEqual(before)
  })
})
