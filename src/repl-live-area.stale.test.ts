/**
 * A session that another process rewound (U-CLI-10): nothing is sent, no text
 * is lost, and the notice shows one time. One case uses the real session and
 * the real store.
 *
 * @module repl-live-area.stale.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { copyFileSync, readFileSync, renameSync } from "node:fs"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { InteractiveSession } from "./interactive-session.ts"
import { type StartOptions, settle, startRepl, until } from "./repl-live-area.rewind.fixtures.ts"
import { textCoreDeps } from "./test-utils/text-fixture-providers.ts"

type Repl = Awaited<ReturnType<typeof startRepl>>
const open: Repl[] = []
afterEach(async () => {
  for (const t of open.splice(0)) await t.stop()
})
async function start(o?: StartOptions): Promise<Repl> {
  const t = await startRepl(o)
  open.push(t)
  return t
}
const notices = (t: Repl) => t.screen().split("Another process rewound this session").length - 1
const elsewhere = () => Object.assign(new Error("replaced"), { code: "rewound_elsewhere" })

describe("a stale session", () => {
  it("Enter sends nothing, the text stays, and the notice prints one time", async () => {
    const t = await start({ isStale: () => true })
    t.submit("my text")
    await settle()
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("my text")
    t.stdin.send("\r")
    await settle()
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("my text")
    expect(notices(t)).toBe(1)
  })

  it("a queue row stays at its position with the warning band", async () => {
    let stale = false
    const t = await start({ isStale: () => stale })
    t.submit("first")
    await until(() => t.runs.length === 1)
    t.submit("second")
    t.report("report")
    await settle()
    stale = true
    expect(t.runs[0]?.queue?.take()).toBeNull()
    t.runs[0]?.finish()
    await settle()
    expect(t.runs).toHaveLength(1)
    expect(t.band()).toContain("2 prompts not sent: another process rewound this session")
    expect(t.band().indexOf("second")).toBeLessThan(t.band().indexOf("report"))
    expect(notices(t)).toBe(1)
  })

  it("a turn that gets the error stops: its typed prompt is in the editor", async () => {
    const t = await start()
    t.submit("first")
    await until(() => t.runs.length === 1)
    t.submit("second")
    await settle()
    t.runs[0]?.fail(elsewhere())
    await settle()
    expect(t.buffer()).toBe("first")
    expect(t.runs).toHaveLength(1)
    expect(t.band()).toContain("1 prompt not sent")
    expect(notices(t)).toBe(1)
  })

  it("a report whose turn gets the error goes back to position 0", async () => {
    const t = await start()
    t.report("report")
    await until(() => t.runs.length === 1)
    t.submit("second")
    await settle()
    t.runs[0]?.fail(elsewhere())
    await settle()
    expect(t.buffer()).toBe("")
    expect(t.band()).toContain("2 prompts not sent")
    expect(t.band().indexOf("report")).toBeLessThan(t.band().indexOf("second"))
  })
})

describe("with the real session and store", () => {
  /** A real session whose model waits for `reply`. */
  async function real(toolFirst = false) {
    const reply = Promise.withResolvers<void>()
    let sends = 0
    let store: SessionStore | undefined
    const t = await start({
      agent: async (loader, dir, sid) => {
        store = SessionStore.open({
          sid,
          dir,
          model: "claude-sonnet-4-5",
          cwd: dir,
          systemHash: "",
          toolsHash: "",
          agentVersion: "test",
          staleCheck: true,
        })
        return InteractiveSession.create({
          ...textCoreDeps(),
          auth: { type: "api-key", token: "test" },
          model: "claude-sonnet-4-5",
          loader,
          modeManager: null,
          store,
          blobStore: null,
          saveEcho: null,
          turnAttachments: [],
          sendFn: async function* () {
            sends++
            await reply.promise
            if (toolFirst && sends === 1) {
              return {
                blocks: [{ type: "tool_use", id: "call-1", name: "NoSuchTool", input: {} }],
                text: "",
                stopReason: "tool_use",
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            }
            yield "done"
            return {
              blocks: [{ type: "text", text: "done" }],
              text: "done",
              stopReason: "end_turn",
              usage: { input_tokens: 1, output_tokens: 1 },
            }
          },
        } as never)
      },
    })
    const path = store?.path ?? ""
    const records = () =>
      readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { kind: string; origin?: unknown })
    /** Replace the file, as a rewind of another process does. */
    const replace = () => {
      copyFileSync(path, `${path}.new`)
      renameSync(`${path}.new`, path)
    }
    return { t, reply, records, replace, sends: () => sends }
  }

  it("the origin of a typed prompt and of a report is in the session file", async () => {
    const { t, reply, records } = await real()
    reply.resolve()
    t.submit("typed")
    await until(() => records().some((r) => r.kind === "assistant"))
    t.report("report")
    const users = () => records().filter((r) => r.kind === "user")
    await until(() => users().length === 2)
    expect(users().map((r) => r.origin)).toEqual([
      { source: "user" },
      { source: "inject", injectSource: "subagent:A1" },
    ])
  })

  it("a mid-turn drain writes the origin of its group", async () => {
    const { t, reply, records, sends } = await real(true)
    t.submit("typed")
    await until(() => sends() === 1)
    t.submit("more")
    await settle()
    reply.resolve()
    await until(() => sends() === 2)
    const last = records().findLast((r) => r.kind === "user")
    expect(last?.origin).toEqual({ source: "user", midTurn: true })
  })

  it("a replace during a turn stops it: no new record, and the prompt is back", async () => {
    const { t, reply, records, replace, sends } = await real()
    t.submit("typed")
    await until(() => sends() === 1)
    replace()
    const before = records().length
    reply.resolve()
    await until(() => t.buffer() === "typed")
    expect(records()).toHaveLength(before)
    expect(notices(t)).toBe(1)
    t.stdin.send("\r")
    await settle()
    expect(sends()).toBe(1)
    expect(t.buffer()).toBe("typed")
  })
})
