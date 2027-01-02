/**
 * Host-mode resume and the rewind switch. With the switch on, the store sees a
 * rewind by another process, the run stops with a clear message and writes
 * nothing, and the note of a "Rewind and stop" goes to the model. With the
 * switch off, nothing changes.
 *
 * @module startup/host-resume.rewind.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { EventEmitter } from "node:events"
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs"
import { join } from "node:path"
import {
  type BuildAgentCoreDeps,
  createLifecyclePort,
} from "@minimal-agent/core/host-kit/build-agent-core"
import type { HostModeContext, HostSession } from "@minimal-agent/core/host-kit/host-mode"
import type { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { prepareHostResume } from "./host-resume.ts"
import { type HostRuntimeWithCapabilities, runHostMode } from "./run-host-mode.ts"

const SID = "00000000-0000-4000-8000-5d1f0c2b7a90"
const ON = { MINIMAL_AGENT_REWIND_UX: "1" }
const OFF = { MINIMAL_AGENT_REWIND_UX: "0" }
const NOTE = "The user went back to prompt 2. (rewind at 11:20:07)"
const TMP = join(import.meta.dir, "..", "..", "tmp")
const savedExitCode = process.exitCode
let dir = ""
let path = ""

beforeEach(() => {
  mkdirSync(TMP, { recursive: true })
  dir = mkdtempSync(join(TMP, "host-resume-rewind-"))
  const store = SessionStore.open({
    sid: SID,
    dir,
    model: "model-a",
    cwd: process.cwd(),
    systemHash: "",
    toolsHash: "",
    agentVersion: "test",
  })
  store.appendUser("first question")
  store.appendAssistant([{ type: "text", text: "first answer" }], "end_turn")
  path = store.path
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  process.exitCode = savedExitCode ?? 0
})

/** Replace the file, as a rewind of another process does. */
function replaceFile(): void {
  copyFileSync(path, `${path}.new`)
  renameSync(`${path}.new`, path)
}
/** The record of a "Rewind and stop" at the end of the file. */
function addRewind(): void {
  const notePending = { firstRemoved: 2, lastRemoved: 2, filesThatStay: [], text: NOTE }
  const record = {
    kind: "history_edit",
    ts: "2027-01-01T11:20:07.000Z",
    targetUserId: "gone",
    backupSid: `${SID}-backup-01`,
    droppedRecordCount: 2,
    mode: "stop",
    notePending,
  }
  appendFileSync(path, `${JSON.stringify(record)}\n`)
}

describe("prepareHostResume", () => {
  const base = { model: "m", loader: null, modeManager: null } as unknown as BuildAgentCoreDeps
  it.each([
    [ON, true],
    [OFF, false],
  ])("opens the store with the rewind options of the switch (%j)", (env, want) => {
    const open = spyOn(SessionStore, "open")
    try {
      prepareHostResume(SID, base, dir, { write: () => true }, env)
      expect(open.mock.calls.map(([o]) => [o.staleCheck, o.rewindSweep])).toEqual([[want, want]])
    } finally {
      open.mockRestore()
    }
  })
})

/** Resume in host mode and give the session to `use`. */
async function host(
  env: Record<string, string>,
  use: (session: HostSession) => Promise<void>,
  onSend: () => void = () => {},
) {
  const requests: string[] = []
  const stderr: string[] = []
  let hooks = 0
  const handler = async (ctx: HostModeContext) => {
    await use(await (ctx.runtime as HostRuntimeWithCapabilities).resumeSession(SID))
    return 0
  }
  await runHostMode({
    hostModeId: "test",
    hostModeArgv: [],
    promptSource: { kind: "none" },
    loader: {
      findHostMode: () => ({ spec: { id: "test" }, pluginId: "p", handler }),
      hooks: () => ({
        emitChain: async (_c: string, payload: unknown) => {
          hooks++
          return { payload, halted: false }
        },
      }),
    } as unknown as PluginLoader,
    sessionDeps: {
      auth: { type: "api-key", token: "test" },
      model: "model-a",
      sendFn: async function* (o: { messages: unknown }) {
        requests.push(JSON.stringify(o.messages))
        onSend()
        yield "ok"
        return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
      },
      loader: null,
      modeManager: null,
      store: null,
      blobStore: null,
      saveEcho: null,
      turnAttachments: [],
    } as unknown as BuildAgentCoreDeps,
    sessionId: "ba0ad20f-0000-4000-8000-cf4c4732fd3b",
    hostLifecycle: createLifecyclePort(null),
    stderr: { write: (s: string) => stderr.push(s) > 0 },
    sessionsDir: dir,
    signalSource: new EventEmitter() as unknown as Pick<NodeJS.Process, "on" | "removeListener">,
    env,
  })
  return { requests, stderr: stderr.join(""), hooks }
}

/** One run. Gives the error of the entries and of the result. */
async function runOnce(session: HostSession, text: string): Promise<unknown[]> {
  const run = session.run(text, { emitDeltas: true, signal: new AbortController().signal })
  const errors: unknown[] = []
  try {
    for await (const _ of run) {
      // drain only
    }
  } catch (err) {
    errors.push(err)
  }
  await run.result.catch((err: unknown) => errors.push(err))
  return errors
}
const STOPPED = { code: "rewound_elsewhere", message: expect.stringContaining("Another process") }

describe("a host-mode session that another process rewound", () => {
  it("sends nothing and writes nothing, in each later run, with one line on stderr", async () => {
    let before = ""
    const all: unknown[] = []
    const out = await host(ON, async (session) => {
      replaceFile()
      before = readFileSync(path, "utf8")
      all.push(...(await runOnce(session, "second")), ...(await runOnce(session, "third")))
      await session.close()
    })
    expect(all).toHaveLength(4)
    for (const err of all) expect(err).toMatchObject(STOPPED)
    expect(out.requests).toEqual([])
    expect(out.hooks).toBe(0)
    expect(readFileSync(path, "utf8")).toBe(before)
    expect(out.stderr.split("Another process rewound this session")).toHaveLength(2)
    expect(out.stderr).not.toContain("    at ")
    expect(process.exitCode).toBe(0)
  })

  it("a replace during a turn stops the run: no retry and no new record", async () => {
    let before = ""
    let errors: unknown[] = []
    const out = await host(
      ON,
      async (session) => {
        errors = await runOnce(session, "second")
        await session.close()
      },
      () => {
        replaceFile()
        before = readFileSync(path, "utf8")
      },
    )
    expect(errors).toHaveLength(2)
    for (const err of errors) expect(err).toMatchObject(STOPPED)
    expect(out.requests).toHaveLength(1)
    expect(readFileSync(path, "utf8")).toBe(before)
  })

  it("with the switch off, the run goes on as before", async () => {
    const out = await host(OFF, async (session) => {
      replaceFile()
      expect(await runOnce(session, "second")).toEqual([])
      await session.close()
    })
    expect(out.requests).toHaveLength(1)
    expect(out.stderr).not.toContain("Another process")
    expect(readFileSync(path, "utf8")).toContain("second")
  })
})

describe("the note of a Rewind and stop", () => {
  it.each([
    [ON, 2],
    [OFF, 1],
  ])("goes to the model in host mode only with the switch on (%j)", async (env, parts) => {
    addRewind()
    const out = await host(env, async (session) => {
      expect(await runOnce(session, "next")).toEqual([])
      await session.close()
    })
    expect(out.requests[0]?.split(NOTE)).toHaveLength(parts)
  })
})
