/**
 * The stale check of the store follows the rewind switch. `SessionStore.open`
 * is a fake that throws, so no store opens and no process handler is added.
 *
 * @module startup/session-store-boot.stale.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { bootSessionStores } from "./session-store-boot.ts"

const TMP = join(import.meta.dir, "..", "..", "tmp")
const ENV = ["MINIMAL_AGENT_HOME", "MINIMAL_AGENT_REWIND_UX"] as const
const saved: Record<string, string | undefined> = {}
let home = ""

beforeEach(() => {
  mkdirSync(TMP, { recursive: true })
  home = mkdtempSync(join(TMP, "store-stale-"))
  for (const name of ENV) saved[name] = process.env[name]
  process.env.MINIMAL_AGENT_HOME = home
})
afterEach(() => {
  for (const name of ENV) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  rmSync(home, { recursive: true, force: true })
})

/** Boot with the switch value, and give the options of each `SessionStore.open`. */
async function opens(flag: string | undefined, resumeSid: string | null) {
  if (flag === undefined) delete process.env.MINIMAL_AGENT_REWIND_UX
  else process.env.MINIMAL_AGENT_REWIND_UX = flag
  const open = spyOn(SessionStore, "open").mockImplementation(() => {
    throw new Error("no store in this test")
  })
  const fork = spyOn(SessionStore, "fork").mockImplementation(() => ({}) as SessionStore)
  try {
    const { store } = await bootSessionStores({
      sid: "dst",
      resumeSid,
      resumeSameSid: resumeSid === "dst",
      selectedModel: "m",
      providerId: "p",
      systemHash: "",
      toolsHash: "",
      output: { write: () => true },
    })
    expect(store).toBeNull()
    return open.mock.calls.map(([options]) => options)
  } finally {
    open.mockRestore()
    fork.mockRestore()
  }
}

describe("the sweep of rewind leftovers", () => {
  it("follows the switch on each open", async () => {
    for (const resumeSid of [null, "dst"]) {
      expect((await opens("0", resumeSid)).map((o) => o.rewindSweep)).toEqual([false])
    }
    for (const resumeSid of [null, "dst", "src"]) {
      expect((await opens("1", resumeSid)).map((o) => o.rewindSweep)).toEqual([true])
    }
  })
})

describe("the stale check of the session store", () => {
  it("is off with the switch off", async () => {
    expect((await opens("0", null)).map((o) => o.staleCheck)).toEqual([false])
  })

  it("is on with the switch on, for a new session and an in-place resume", async () => {
    expect((await opens("1", null)).map((o) => o.staleCheck)).toEqual([true])
    const [resumed] = await opens("1", "dst")
    expect(resumed).toMatchObject({ staleCheck: true, existsOk: true })
    const [forked] = await opens("1", "src")
    expect(forked).toMatchObject({ sid: "dst", staleCheck: true, existsOk: true })
  })
})
