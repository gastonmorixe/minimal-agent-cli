/**
 * The note of a rewind survives a turn that is rolled back (RW-071): the next
 * prompt tells the model which files stay. The live loop, the session and the
 * store are real. The model is a fake.
 *
 * @module repl-rewind.note.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import type { Message } from "@minimal-agent/core/sdk/messages"
import { InteractiveSession } from "./interactive-session.ts"
import { settle, startRepl, until } from "./repl-live-area.rewind.fixtures.ts"
import { fixtureSideband, textCoreDeps } from "./test-utils/text-fixture-providers.ts"

// The name has a character that a codec can escape.
const NOTE = "The user went back to prompt 1. These files stay: a&b.ts (rewind at 11:20:07)"
const TAIL = "(rewind at 11:20:07)"

const OVERFLOW = "context_length_exceeded: too long"

type Repl = Awaited<ReturnType<typeof startRepl>>
const open: Repl[] = []
afterEach(async () => {
  for (const t of open.splice(0)) await t.stop()
})

type Step = "answer" | "wait" | "fail" | "overflow"

/** A REPL with a real session. Each request takes the next step, then "answer". */
async function real(steps: Step[], on = true) {
  const requests: string[] = []
  let session: InteractiveSession | undefined
  const t = await startRepl({
    on,
    agent: async (loader, dir, sid) => {
      // The loader and the core share one codec, as in the real CLI.
      loader.sideband = fixtureSideband
      const store = SessionStore.open({
        sid,
        dir,
        model: "claude-sonnet-4-5",
        cwd: dir,
        systemHash: "",
        toolsHash: "",
        agentVersion: "test",
      })
      session = await InteractiveSession.create({
        ...textCoreDeps(),
        auth: { type: "api-key", token: "test" },
        model: "claude-sonnet-4-5",
        loader,
        modeManager: null,
        store,
        blobStore: null,
        saveEcho: null,
        turnAttachments: [],
        sendFn: async function* (o: { messages: Message[]; signal?: AbortSignal }) {
          requests.push(JSON.stringify(o.messages))
          const step = steps.shift() ?? "answer"
          if (step === "fail") throw new Error("the request failed")
          if (step === "overflow") throw new Error(OVERFLOW)
          if (step === "wait") {
            await new Promise((_, reject) => {
              const stop = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
              if (o.signal?.aborted) stop()
              o.signal?.addEventListener("abort", stop)
            })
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
      return session
    },
  })
  open.push(t)
  const core = () => {
    if (!session) throw new Error("no session")
    return session.agentCore()
  }
  /** One act with the marker data of the panel. */
  const act = async (note = NOTE) => {
    const host = t.handlers[0] as unknown as {
      setMarker(data: object): void
      afterWrite(done: object): Promise<boolean>
    }
    host.setMarker({ title: "↶ Rewound", rows: [], note })
    await host.afterWrite({ kind: "rewind", mode: "send", modelMessages: [] })
  }
  const idle = async () => {
    await until(() => core().history().at(-1)?.role !== "user")
    await settle()
  }
  return { t, requests, core, act, idle }
}
const count = (text: string | undefined, part = TAIL) => (text ?? "").split(part).length - 1

describe("the note of a rewind", () => {
  it("goes to the model one time when the first prompt completes", async () => {
    const r = await real([])
    await r.act()
    r.t.submit("one")
    await until(() => r.requests.length === 1)
    await r.idle()
    r.t.submit("two")
    await until(() => r.requests.length === 2)
    expect(r.requests.map((text) => count(text))).toEqual([1, 1])
  })

  it("is in the second prompt after Esc stopped the first one", async () => {
    const r = await real(["wait"])
    await r.act()
    r.t.submit("one")
    await until(() => r.requests.length === 1)
    r.t.stdin.send("\x1b[27u")
    await until(() => r.t.buffer() === "one")
    await settle()
    r.t.stdin.send("\r")
    await until(() => r.requests.length === 2)
    await r.idle()
    expect(r.requests.map((text) => count(text))).toEqual([1, 1])
    r.t.submit("three")
    await until(() => r.requests.length === 3)
    expect(count(r.requests[2])).toBe(1)
  })

  it("is in the second prompt after the first one failed, also with 2 notes", async () => {
    const r = await real(["fail"])
    await r.act()
    await r.act("The user went back again. (rewind at 11:20:09)")
    r.t.submit("one")
    await until(() => r.t.screen().includes("the request failed"))
    await settle()
    r.t.submit("two")
    await until(() => r.requests.length === 2)
    expect(count(r.requests[1])).toBe(1)
    expect(count(r.requests[1], "(rewind at 11:20:09)")).toBe(1)
  })

  it("is not added again when the model answered before a later turn stopped", async () => {
    const r = await real(["answer", "wait"])
    await r.act()
    r.t.submit("one")
    await until(() => r.requests.length === 1)
    await r.idle()
    r.t.submit("two")
    await until(() => r.requests.length === 2)
    r.t.stdin.send("\x1b[27u")
    await until(() => r.t.buffer() === "two")
    await settle()
    r.t.stdin.send("\r")
    await until(() => r.requests.length === 3)
    expect(r.requests.map((text) => count(text))).toEqual([1, 1, 1])
  })

  it("is in each request one time after a context overflow, also when the retry fails", async () => {
    const r = await real(["answer", "overflow", "overflow"])
    r.t.submit("before")
    await until(() => r.requests.length === 1)
    await r.idle()
    const host = r.core()
    host.addSessionContext([{ text: NOTE, position: "after" }])
    // The compaction is a fake: it drops the chat, as a summary does.
    host.compact = async () => {
      host.replaceMessages([])
      return { kind: "local", messagesBefore: 3, messagesAfter: 0 } as never
    }
    r.t.submit("one")
    await until(() => r.requests.length === 3)
    await until(() => r.t.buffer() === "one")
    await settle()
    r.t.stdin.send("\r")
    await until(() => r.requests.length === 4)
    expect(r.requests.slice(1).map((text) => count(text))).toEqual([1, 1, 1])
  })

  it("with the switch off, a rollback adds nothing", async () => {
    const r = await real(["fail"], false)
    r.core().addSessionContext([{ text: NOTE, position: "after" }])
    r.t.submit("one")
    await until(() => r.t.screen().includes("the request failed"))
    await settle()
    r.t.submit("two")
    await until(() => r.requests.length === 2)
    expect(r.requests.map((text) => count(text))).toEqual([1, 0])
  })
})
