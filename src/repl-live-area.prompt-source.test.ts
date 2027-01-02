/**
 * `prompt.submitted` on the live-area REPL path carries `source` (SPEC §6.1):
 * typed text is `user`, the registry-less `/continue` fallback is `continue`,
 * the context-recovery retry is `recovery`, and a `prompt.inject` emit is
 * `inject` (also when the plugin gives its own `source`). The old payload
 * fields stay.
 *
 * `editor.submitted` (the history contract) fires once for each non-blank
 * line typed in the editor, with the raw text, before command dispatch; it
 * never fires for `prompt.inject`, recovery or `/continue`.
 *
 * The raw plugin source of a `prompt.inject` emit (memory summary phase 6c)
 * goes to `prompt.submitted.injectSource`, to the `turn.willStart` payload
 * `source`, and to the agent run option `source`. Typed text has none.
 *
 * @module repl-live-area.prompt-source.test
 */

import { afterAll, afterEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { queueFilePath } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"
import { EditorController } from "./editor-controller.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

class FakeTTYInput extends EventEmitter {
  isTTY = true
  setEncoding(_e: BufferEncoding): this {
    return this
  }
  resume(): this {
    return this
  }
  pause(): this {
    return this
  }
  setRawMode(_v: boolean): this {
    return this
  }
  send(chunk: string): void {
    this.emit("data", chunk)
  }
}

class FakeOutput {
  isTTY = true
  columns = 80
  rows = 24
  text = ""
  write(chunk: string | Uint8Array): boolean {
    this.text += String(chunk)
    return true
  }
}

// The queue store writes `<sid>.queue` here, not in the real sessions dir.
mkdirSync(join(process.cwd(), "tmp"), { recursive: true })
const sessionsDir = mkdtempSync(join(process.cwd(), "tmp", "psrc-sessions-"))
const sids: string[] = []
afterEach(() => {
  for (const sid of sids) rmSync(queueFilePath(sid, sessionsDir), { force: true })
  sids.length = 0
})
afterAll(() => {
  rmSync(sessionsDir, { recursive: true, force: true })
})

/** Wait until `done()` is true, or until `ms` milliseconds go by. */
async function poll(done: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
}

/** A host command `/expandme` that expands to `EXPANDED`. */
function expandCommand(): ResolvedCommand {
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name: "expandme",
      summary: "test expand",
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async () => ({ kind: "expand", prompt: "EXPANDED" }),
  }
}

type Submitted = Record<string, unknown>

/**
 * A plugin-less loader whose bus records `prompt.submitted` and
 * `editor.submitted`, and whose hooks record each `turn.willStart` payload.
 */
async function spyLoader(
  sid: string,
  seen: Submitted[],
  typed: Submitted[],
  wills: Submitted[],
): Promise<PluginLoader> {
  const missing = join(process.cwd(), "tmp", `no-plugins-${randomUUID()}`)
  const bus = new EventBus()
  const emit = bus.emit.bind(bus)
  bus.emit = ((event: string, payload: unknown) => {
    if (event === "prompt.submitted") seen.push(payload as Submitted)
    if (event === "editor.submitted") typed.push(payload as Submitted)
    return emit(event as never, payload as never)
  }) as typeof bus.emit
  const loader = await PluginLoader.load({
    bus,
    sessionId: sid,
    embeddedDir: missing,
    roots: { project: [join(missing, "plugins")] },
    logger: () => {},
  })
  const hooks = loader.hooks()
  const chain = hooks.emitChain.bind(hooks)
  hooks.emitChain = ((channel: string, payload: unknown, opts?: never) => {
    if (channel === "turn.willStart") wills.push({ ...(payload as Submitted) })
    return chain(channel, payload, opts)
  }) as typeof hooks.emitChain
  return loader
}

/** The I/O that a custom `how` drives. */
interface Drive {
  stdin: FakeTTYInput
  sid: string
  loader: PluginLoader
}

/** Run the REPL, type (or inject) `line`, wait for the turn(s), then quit. */
async function submitOne(
  line: string,
  agentExtra: Partial<ReplAgentLike> = {},
  how: "type" | "inject" | ((io: Drive) => Promise<void>) = "type",
  done?: () => boolean,
  beforeStart?: (loader: PluginLoader, sid: string) => Promise<void>,
) {
  const sid = `ma-psrc-${randomUUID()}`
  sids.push(sid)
  const seen: Submitted[] = []
  const typed: Submitted[] = []
  const wills: Submitted[] = []
  const runs: string[] = []
  const runSources: (string | undefined)[] = []
  const loader = await spyLoader(sid, seen, typed, wills)
  const agent: ReplAgentLike = {
    pluginLoader: () => loader,
    async *run(text: string, opts) {
      runs.push(text)
      runSources.push(opts?.source)
      yield "ok\n"
      return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
    },
    ...agentExtra,
  }
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as never })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as never,
    output: output as never,
  })
  await beforeStart?.(loader, sid)
  const repl = runRepl(agent, {
    output: output as never,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: sid,
    sessionsDir,
  })
  await new Promise((r) => setTimeout(r, 20))
  if (typeof how === "function") {
    await how({ stdin, loader, sid })
  } else if (how === "inject") {
    loader.bus().emit("prompt.inject", { text: line, source: "cron:abc" })
  } else {
    stdin.send(line)
    stdin.send("\r")
  }
  if (done) await poll(done)
  else await new Promise((r) => setTimeout(r, 200))
  const draft = editor.buffer().toString()
  if (draft) editor.setBuffer("")
  stdin.send("\x03")
  stdin.send("\x03")
  await repl
  return { seen, typed, wills, runs, runSources, sid, draft, output: output.text }
}

describe("runReplLiveArea prompt.submitted source", () => {
  it("restores failed queued retries after a restart without another compact", async () => {
    let calls = 0
    let compacts = 0
    const { draft, output } = await submitOne(
      "",
      {
        async *run() {
          calls++
          throw new Error("context_length_exceeded")
        },
        compact: async () => {
          compacts++
          throw new Error("unwanted compact")
        },
      },
      async () => {},
      undefined,
      async (_, sid) => {
        const row = { text: "expanded", commitLines: [], source: "recovery", ownTurn: true }
        await Bun.write(
          queueFilePath(sid, sessionsDir),
          JSON.stringify([
            { ...row, retryDraft: "typed" },
            { ...row, injectSource: "digest" },
            { ...row, injectSource: "intercom" },
          ]),
        )
      },
    )
    expect(calls).toBe(3)
    expect(compacts).toBe(0)
    expect(draft).toBe("typed")
    expect(output.match(/The prompt is back in the editor/g)).toHaveLength(1)
    expect(output).toContain("digest")
    expect(output).toContain("IntercomInbox")
  })

  it("typed text: source 'user', and the old fields stay", async () => {
    const { seen, sid } = await submitOne("hello")
    expect(seen).toEqual([
      { text: "hello", cwd: process.cwd(), sid, exit: "submitted", queuePos: 0, source: "user" },
    ])
  })

  it("prompt.inject emit: source 'inject', the plugin source in injectSource", async () => {
    const { seen, runs, sid } = await submitOne("scheduled ping", {}, "inject")
    expect(runs).toEqual(["scheduled ping"])
    expect(seen).toEqual([
      {
        text: "scheduled ping",
        cwd: process.cwd(),
        sid,
        exit: "submitted",
        queuePos: 0,
        source: "inject",
        injectSource: "cron:abc",
      },
    ])
  })

  it("prompt.inject emit: the turn.willStart payload and the run get the raw source", async () => {
    const { wills, runSources } = await submitOne("scheduled ping", {}, "inject")
    expect(wills).toHaveLength(1)
    expect(wills[0]).toMatchObject({ text: "scheduled ping", source: "cron:abc" })
    expect(runSources).toEqual(["cron:abc"])
  })

  it("prompt.inject with no source: no injectSource and no turn source", async () => {
    const { seen, wills, runSources } = await submitOne("ping", {}, async ({ loader }) => {
      loader.bus().emit("prompt.inject", { text: "ping" })
    })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ source: "inject" })
    expect("injectSource" in (seen[0] as object)).toBe(false)
    expect(wills).toHaveLength(1)
    expect("source" in (wills[0] as object)).toBe(false)
    expect(runSources).toEqual([undefined])
  })

  it("typed text: no turn source", async () => {
    const { wills, runSources } = await submitOne("hello")
    expect(wills).toHaveLength(1)
    expect("source" in (wills[0] as object)).toBe(false)
    expect(runSources).toEqual([undefined])
  })

  it("an inject and a typed line in the queue: only the first turn has a source", async () => {
    let calls = 0
    const runs: string[] = []
    const runSources: (string | undefined)[] = []
    const { wills } = await submitOne(
      "",
      {
        async *run(text: string, opts) {
          calls++
          runs.push(text)
          runSources.push(opts?.source)
          // Hold the first turn, so the typed line waits in the queue.
          if (calls === 1) await new Promise((r) => setTimeout(r, 60))
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ stdin, loader }) => {
        loader.bus().emit("prompt.inject", { text: "summarize", source: "memory-summary" })
        await new Promise((r) => setTimeout(r, 15))
        stdin.send("typed next")
        stdin.send("\r")
      },
      () => runs.length === 2,
    )
    expect(runs).toEqual(["summarize", "typed next"])
    expect(runSources).toEqual(["memory-summary", undefined])
    expect(wills.map((w) => [w.text, w.source])).toEqual([
      ["summarize", "memory-summary"],
      ["typed next", undefined],
    ])
    expect("source" in (wills[1] as object)).toBe(false)
  })

  it("restores only explicit scheduled commands and refuses control commands", async () => {
    const { runs } = await submitOne(
      "",
      {},
      async () => {},
      undefined,
      async (loader, sid) => {
        loader.registerHostCommand(expandCommand())
        const row = {
          text: "/expandme",
          commitLines: [],
          kind: "command",
          injectSource: "cron:a",
          schedule: { id: "a", instanceKey: "job:a", delivery: "latest", triggeredAt: 1 },
        }
        const control = expandCommand()
        loader.registerHostCommand({
          ...control,
          spec: { ...control.spec, name: "switchme", control: true },
        })
        const rows = [
          { ...row, text: "/switchme" },
          row,
          { ...row, text: "/expandme prompt", kind: undefined },
          { ...row, text: "/expandme invalid", schedule: {} },
          { text: "/expandme legacy", commitLines: [] },
        ]
        await Bun.write(queueFilePath(sid, sessionsDir), JSON.stringify(rows))
      },
    )
    expect(runs).toEqual(["EXPANDED", "/expandme prompt", "/expandme invalid", "/expandme legacy"])
  })

  it("replaces pending latest in place and cancels only that schedule", async () => {
    const tick = (text: string, id = "a", delivery = "latest") => ({
      text,
      source: "cron:a",
      schedule: { id, instanceKey: `job:${id}`, delivery, triggeredAt: Date.now() },
    })
    const { takes } = await injectMidTurn(
      [
        tick("old"),
        tick("all1", "a", "all"),
        tick("remove", "b"),
        { text: "once", source: "cron:b" },
        tick("all2", "a", "all"),
        { cancel: "a", sessionId: undefined },
        { cancel: "a", sessionId: "other" },
        tick("new"),
        { ...tick("delayed"), schedule: { ...tick("delayed").schedule, triggeredAt: 1 } },
        { ...tick("missing"), sessionId: undefined },
        { ...tick("wrong"), sessionId: "other" },
        { cancel: "b" },
        tick("late", "b"),
      ],
      1,
    )
    expect(takes).toEqual(["new\n\nall1\n\nonce\n\nall2"])
  })

  async function injectMidTurn(
    payload: Record<string, unknown> | Record<string, unknown>[],
    turns: number,
  ) {
    const runs: string[] = []
    const runSources: (string | undefined)[] = []
    const takes: (string | null)[] = []
    let release = (): void => {}
    const held = new Promise<void>((r) => {
      release = r
    })
    await submitOne(
      "",
      {
        async *run(text: string, opts) {
          runs.push(text)
          runSources.push(opts?.source)
          if (runs.length === 1) {
            await held
            takes.push(opts?.inputQueue?.take() ?? null)
          }
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ stdin, loader, sid }) => {
        stdin.send("first")
        stdin.send("\r")
        await poll(() => runs.length === 1)
        for (const event of Array.isArray(payload) ? payload : [payload]) {
          const sessionId = "sessionId" in event ? event.sessionId : sid
          if (typeof event.cancel === "string") {
            loader.bus().emit("schedule.cancel", {
              sessionId,
              id: event.cancel,
              instanceKey: `job:${event.cancel}`,
            })
          } else loader.bus().emit("prompt.inject", { ...event, sessionId })
        }
        await new Promise((r) => setTimeout(r, 15))
        release()
      },
      () => runs.length === turns && takes.length === 1,
    )
    return { runs, runSources, takes }
  }

  it("replaces only matching pending wakes at their original queue position", async () => {
    const runs: string[] = []
    const wake = { source: "intercom", coalesceKey: "intercom-wake" }
    await submitOne(
      "",
      {
        async *run(text: string) {
          runs.push(text)
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ loader }) => {
        const emit = (text: string, extra: Record<string, unknown> = {}) =>
          loader.bus().emit("prompt.inject", { ...wake, text, ...extra })
        emit("active")
        await poll(() => runs.includes("active"))
        emit("old")
        emit("other", { source: "other" })
        emit("separate", { ownTurn: true })
        emit("different", { coalesceKey: "other" })
        emit("latest")
        for (const extra of [
          { source: " " },
          { coalesceKey: " " },
          { coalesceKey: "x".repeat(129) },
        ]) {
          emit("a", extra)
          emit("b", extra)
        }
        emit("done", { source: "sentinel" })
      },
      () => runs.includes("done"),
    )
    expect(runs).toEqual([
      "active",
      "latest",
      "other",
      "separate",
      "different",
      "a",
      "b",
      "a",
      "b",
      "a",
      "b",
      "done",
    ])
  })

  it("an ownTurn inject does not drain mid-turn: it gets its own turn and source", async () => {
    const { runs, runSources, takes } = await injectMidTurn(
      { text: "summarize", source: "memory-summary", ownTurn: true },
      2,
    )
    expect(takes).toEqual([null])
    expect(runs).toEqual(["first", "summarize"])
    expect(runSources).toEqual([undefined, "memory-summary"])
  })

  it("an inject with a source and no ownTurn still drains into the running turn", async () => {
    const { runs, takes } = await injectMidTurn({ text: "peer ping", source: "intercom" }, 1)
    expect(takes).toEqual(["peer ping"])
    expect(runs).toEqual(["first"])
  })

  it("an inject of a slash command that expands: the turn has no source", async () => {
    const runs: string[] = []
    const runSources: (string | undefined)[] = []
    const { wills } = await submitOne(
      "",
      {
        async *run(text: string, opts) {
          runs.push(text)
          runSources.push(opts?.source)
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ loader }) => {
        loader.registerHostCommand(expandCommand())
        loader.bus().emit("prompt.inject", { text: "/expandme", source: "cron:abc" })
      },
      () => runs.length === 1,
    )
    expect(runs).toEqual(["EXPANDED"])
    expect(runSources).toEqual([undefined])
    expect(wills).toHaveLength(1)
    expect("source" in (wills[0] as object)).toBe(false)
  })

  it("prompt.inject of a blank text: no prompt.submitted", async () => {
    const { seen, runs } = await submitOne("   ", {}, "inject")
    expect(seen).toEqual([])
    expect(runs).toEqual([])
  })

  it("prompt.inject of '/continue' still goes to the command path", async () => {
    let resumed = 0
    const { seen } = await submitOne(
      "/continue",
      {
        noteSessionResumed: () => {
          resumed++
        },
      },
      "inject",
    )
    expect(resumed).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ text: "", source: "continue" })
  })

  it("/continue fallback (no registry command): source 'continue' with empty text", async () => {
    let resumed = 0
    const { seen } = await submitOne("/continue", {
      noteSessionResumed: () => {
        resumed++
      },
    })
    expect(resumed).toBe(1)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ text: "", exit: "submitted", source: "continue" })
  })

  it("queues a new keyed wake after a tool boundary drains its predecessor", async () => {
    const wake = { source: "intercom", coalesceKey: "mail" }
    const runs: string[] = []
    const takes: (string | null)[] = []
    let ready = false
    await submitOne(
      "",
      {
        async *run(text, opts) {
          runs.push(text)
          if (text === "first") {
            await poll(() => ready)
            takes.push(opts?.inputQueue?.take() ?? null)
          }
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ stdin, loader }) => {
        stdin.send("first")
        stdin.send("\r")
        await poll(() => runs.length === 1)
        loader.bus().emit("prompt.inject", { ...wake, text: "old" })
        await new Promise((r) => setTimeout(r, 15))
        ready = true
        await poll(() => takes.length === 1)
        loader.bus().emit("prompt.inject", { ...wake, text: "new" })
      },
      () => runs.includes("new"),
    )
    expect(takes).toEqual(["old"])
    expect(runs).toEqual(["first", "new"])
  })

  it("context overflow: restoring typed text closes queue navigation", async () => {
    const runs: string[] = []
    let ready = false
    let edited = false
    let openQueue = () => {}
    const { draft } = await submitOne(
      "",
      {
        history: () => [{ role: "user", content: "original" }] as never,
        compact: async () => {
          openQueue()
          throw new Error("cannot compact")
        },
        async *run(text) {
          runs.push(text)
          await poll(() => ready)
          if (text === "original") throw new Error("context_length_exceeded: too long")
          if (text === "next") await poll(() => edited)
          yield "ok\n"
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
      },
      async ({ stdin }) => {
        stdin.send("original")
        stdin.send("\r")
        await poll(() => runs.length === 1)
        for (const line of ["next", "last"]) {
          stdin.send(line)
          stdin.send("\r")
        }
        openQueue = () => stdin.send("\x1b[A")
        ready = true
        await poll(() => runs.length === 2)
        stdin.send("d")
        edited = true
      },
    )
    expect(draft).toBe("originald")
    expect(runs).toEqual(["original", "next", "last"])
  })

  for (const scenario of ["refused", "retry overflow", "retry error", "inject refused"]) {
    it(`context overflow: ${scenario} preserves the draft and unrelated queue`, async () => {
      const prev = process.env.MINIMAL_AGENT_AUTO_COMPACT
      delete process.env.MINIMAL_AGENT_AUTO_COMPACT
      const runs: string[] = []
      let compacts = 0
      let ready = false
      const retry = scenario.startsWith("retry")
      try {
        const { draft, output } = await submitOne(
          "",
          {
            async *run(text) {
              runs.push(text)
              await poll(() => ready)
              if (text !== "next" && runs.length < 4) {
                if (text === "expanded" && scenario === "retry error") throw new Error("offline")
                throw new Error("context_length_exceeded: too long")
              }
              yield "ok\n"
              return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
            },
            history: () => [{ role: "user", content: "expanded" }] as never,
            compact: async () => {
              compacts++
              if (!retry) throw new Error("cannot compact")
              return { reason: "exceeded", kind: "local", messagesBefore: 4, messagesAfter: 1 }
            },
          },
          async ({ stdin, loader }) => {
            if (scenario === "inject refused") {
              loader.bus().emit("prompt.inject", { text: "mail", source: "intercom" })
            } else {
              stdin.send("original")
              stdin.send("\r")
            }
            await poll(() => runs.length === 1)
            stdin.send("next")
            stdin.send("\r")
            stdin.send("draft")
            ready = true
          },
        )
        expect(compacts).toBe(1)
        // A retry goes first. A second overflow restores all waiting typed
        // input instead of submitting it to a context known to be full.
        expect(runs).toEqual([
          scenario === "inject refused" ? "mail" : "original",
          ...(retry ? ["expanded"] : []),
          ...(scenario === "retry overflow" ? [] : ["next"]),
        ])
        if (scenario === "retry overflow") {
          expect(draft).toContain("original")
          expect(draft).toContain("next")
          expect(draft.endsWith("draft")).toBe(true)
        } else expect(draft).toBe(scenario === "inject refused" ? "draft" : "original\ndraft")
        expect(output.includes("Intercom wake failed. Read the mail with IntercomInbox.")).toBe(
          scenario === "inject refused",
        )
      } finally {
        if (prev === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
        else process.env.MINIMAL_AGENT_AUTO_COMPACT = prev
      }
    })
  }

  it("context-recovery retry: source 'recovery' after the user submit", async () => {
    const prev = process.env.MINIMAL_AGENT_AUTO_COMPACT
    delete process.env.MINIMAL_AGENT_AUTO_COMPACT
    let calls = 0
    try {
      const { seen } = await submitOne("hello again", {
        async *run(text: string) {
          calls++
          if (calls === 1) throw new Error("context_length_exceeded: too long")
          yield `ok ${text}\n`
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
        history: () => [{ role: "user", content: "hello again" }] as never,
        compact: async () => ({
          reason: "exceeded" as const,
          kind: "local" as const,
          messagesBefore: 4,
          messagesAfter: 1,
        }),
      })
      expect(seen.map((p) => [p.text, p.source])).toEqual([
        ["hello again", "user"],
        ["hello again", "recovery"],
      ])
      expect(calls).toBe(2)
    } finally {
      if (prev === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
      else process.env.MINIMAL_AGENT_AUTO_COMPACT = prev
    }
  })
})

describe("runReplLiveArea editor.submitted (typed input only)", () => {
  it("a typed line emits editor.submitted once, with the raw text", async () => {
    const { typed, sid } = await submitOne("hello")
    expect(typed).toHaveLength(1)
    expect(typed[0]).toEqual({
      text: "hello",
      cwd: process.cwd(),
      sid,
      submittedAt: expect.any(String),
    })
    expect(Number.isNaN(Date.parse(typed[0].submittedAt as string))).toBe(false)
  })

  it("a typed '/cmd args' line is recorded as typed", async () => {
    const { typed, seen } = await submitOne("/plan foo bar")
    expect(typed.map((p) => p.text)).toEqual(["/plan foo bar"])
    expect(seen.map((p) => p.source)).toEqual(["user"])
  })

  it("a typed '/continue' emits the raw line before dispatch, not the expansion", async () => {
    const { typed, seen } = await submitOne("/continue", { noteSessionResumed: () => {} })
    expect(typed.map((p) => p.text)).toEqual(["/continue"])
    expect(seen.map((p) => [p.text, p.source])).toEqual([["", "continue"]])
  })

  it("prompt.inject emits no editor.submitted (prompt.submitted source 'inject')", async () => {
    const { typed, seen } = await submitOne("intercom: 1 message(s) from A1", {}, "inject")
    expect(typed).toEqual([])
    expect(seen.map((p) => p.source)).toEqual(["inject"])
  })

  it("a blank typed line emits nothing", async () => {
    const { typed, seen, runs } = await submitOne("   ")
    expect(typed).toEqual([])
    expect(seen).toEqual([])
    expect(runs).toEqual([])
  })

  it("a recovery retry emits no second editor.submitted", async () => {
    const prev = process.env.MINIMAL_AGENT_AUTO_COMPACT
    delete process.env.MINIMAL_AGENT_AUTO_COMPACT
    let calls = 0
    try {
      const { typed, seen } = await submitOne("retry me", {
        async *run(text: string) {
          calls++
          if (calls === 1) throw new Error("context_length_exceeded: too long")
          yield `ok ${text}\n`
          return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
        },
        history: () => [{ role: "user", content: "retry me" }] as never,
        compact: async () => ({
          reason: "exceeded" as const,
          kind: "local" as const,
          messagesBefore: 4,
          messagesAfter: 1,
        }),
      })
      expect(seen.map((p) => p.source)).toEqual(["user", "recovery"])
      expect(typed.map((p) => p.text)).toEqual(["retry me"])
    } finally {
      if (prev === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
      else process.env.MINIMAL_AGENT_AUTO_COMPACT = prev
    }
  })
})
