/**
 * The work feed on each path of the real live REPL: one start and one end for
 * each piece of work. The editor, the REPL loop, the hook bus, the session and
 * its core are real. Only the transport (`sendFn`) and the terminal are fakes.
 *
 * @module repl-live-area.work-feed.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { queueFilePath } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { WorkDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"
import type { SyntheticTextProvider } from "@minimal-agent/core/plugin-api/types/synthetic-text"
import { EditorController } from "./editor-controller.ts"
import { InteractiveSession } from "./interactive-session.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { attachWorkFeed } from "./startup/work-feed.ts"
import type { TestSendParams, TestSendResult } from "./test-utils/transport-types.ts"
import { waitFor } from "./test-utils/wait-for.ts"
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
  write(_chunk: string | Uint8Array): boolean {
    return true
  }
}

const plugin = { caller: "plugin", source: "test" } as const
const ESC = "\x1b[27u"
const sids: string[] = []
afterEach(() => {
  for (const sid of sids) rmSync(queueFilePath(sid), { force: true })
  sids.length = 0
})

/** Core owns no compact text, and refuses a local compact with no text. */
const COMPACT_TEXT: SyntheticTextProvider = {
  kinds: ["compact.summary_system", "compact.tail_checkpoint", "compact.local_checkpoint"],
  text: (kind) => `[${kind}]`,
}

/** One call of the fake transport, from 1. */
type Send = (call: number, opts: TestSendParams) => Promise<void> | void

interface StartOpts {
  /** Runs before the reply of each call. A throw is a transport error. */
  send?: Send
  /** Change the agent that the REPL gets. */
  wrap?: (session: InteractiveSession) => ReplAgentLike
}

async function start(o: StartOpts = {}) {
  const sid = `ma-feed-${randomUUID()}`
  sids.push(sid)
  const missing = join(process.cwd(), "tmp", `no-plugins-${randomUUID()}`)
  const loader = await PluginLoader.load({
    bus: new EventBus(),
    sessionId: sid,
    embeddedDir: missing,
    roots: { project: [join(missing, "plugins")] },
    logger: () => {},
  })
  let sends = 0
  const session = await InteractiveSession.create({
    auth: { type: "api-key", token: "test-token" },
    model: "test-model",
    sendFn: async function* (opts: TestSendParams): AsyncGenerator<string, TestSendResult> {
      sends++
      await o.send?.(sends, opts)
      yield "ok"
      return { blocks: [{ type: "text", text: "ok" }], text: "ok", stopReason: "end_turn" }
    },
    loader,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
    syntheticTextProviders: [COMPACT_TEXT],
  })
  const log: string[] = []
  /** What the bus delivered. */
  const work: WorkDidChangePayload[] = []
  /** What the feed emitted. The bus delivers it one microtask later. */
  const emitted: string[] = []
  const hooks = loader.hooks()
  hooks.on<WorkDidChangePayload>(
    "work.didChange",
    (p) => {
      work.push(p)
      log.push(`${p.state}:${p.workId}`)
    },
    plugin,
  )
  for (const channel of ["turn.didEnd", "turn.aborted"]) {
    hooks.on(channel, () => log.push(channel), plugin)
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
    doubleEscapeMs: 0,
  })
  // The same connection as in the CLI: the hook bus of the loader, and the core.
  const detach = attachWorkFeed({
    editor,
    emit: (p) => {
      emitted.push(p.state)
      hooks.emitAsync("work.didChange", p)
    },
    core: () => session.agentCore(),
    sid: () => sid,
  })
  const repl = runRepl(o.wrap?.(session) ?? session, {
    output: output as never,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: sid,
  })
  await Bun.sleep(20)
  const until = (what: string, probe: () => boolean) =>
    waitFor(probe, {
      timeoutMs: 3000,
      intervalMs: 2,
      what,
      onTimeout: () => `log: ${log.join(" ")}`,
    })
  const count = (state: WorkDidChangePayload["state"]) =>
    work.filter((p) => p.state === state).length
  return {
    sid,
    log,
    work,
    emitted,
    hooks,
    session,
    editor,
    stdin,
    sends: () => sends,
    count,
    until,
    submit: (text: string) => {
      stdin.send(text)
      stdin.send("\r")
    },
    inject: (text: string, source: string) => loader.bus().emit("prompt.inject", { text, source }),
    /** Wait for `n` ends, then some more time for an event that must not come. */
    async ends(n: number) {
      await until(`${n} idle events`, () => count("idle") >= n)
      await Bun.sleep(60)
    },
    async stop() {
      editor.emit("cancel")
      await repl
      detach()
      await Bun.sleep(0)
    },
  }
}

type Harness = Awaited<ReturnType<typeof start>>

/** Hold each core compact in a `compact.willRun` hook until `release`. */
function holdCompact(t: Harness) {
  const gate = Promise.withResolvers<void>()
  const held = { count: 0, release: () => gate.resolve() }
  t.hooks.on(
    "compact.willRun",
    async () => {
      held.count++
      await gate.promise
    },
    plugin,
  )
  return held
}

/** `n` starts and `n` ends, in pairs with one `workId`, with no overlap. */
function expectPairs(t: Harness, n: number): void {
  const pairs = Array.from({ length: n }, (_, i) => [`active:${i + 1}`, `idle:${i + 1}`]).flat()
  expect(t.work.map((p) => `${p.state}:${p.workId}`)).toEqual(pairs)
  expect(new Set(t.work.map((p) => p.sid))).toEqual(new Set([t.sid]))
}

describe("live REPL work feed: one start and one end", () => {
  it("a normal turn: the turn end comes before the idle", async () => {
    const t = await start()
    t.submit("x")
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "turn.didEnd", "idle:1"])
    expect(t.sends()).toBe(1)
    await t.stop()
    expectPairs(t, 1)
  })

  it("a silent model keeps the work active until the turn ends", async () => {
    const think = Promise.withResolvers<void>()
    const t = await start({ send: () => think.promise })
    t.submit("x")
    await t.until("the request", () => t.sends() === 1)
    await Bun.sleep(60)
    expect(t.log).toEqual(["active:1"])
    think.resolve()
    await t.ends(1)
    await t.stop()
    expectPairs(t, 1)
  })

  it("a turn that a hook halts", async () => {
    const t = await start()
    const atHook: string[] = []
    t.hooks.on(
      "turn.willStart",
      (payload) => {
        atHook.push(...t.emitted)
        return { payload, halt: true }
      },
      plugin,
    )
    t.submit("x")
    await t.ends(1)
    expect(atHook).toEqual(["active"])
    expect(t.log).toEqual(["active:1", "idle:1"])
    expect(t.sends()).toBe(0)
    await t.stop()
    expectPairs(t, 1)
  })

  it("a slow hook does not delay the active, and ESC during the hook gives the idle", async () => {
    const t = await start()
    // This hook never ends by itself. So an `active` that waits for it never comes.
    const never = Promise.withResolvers<void>()
    let atHook: string[] = []
    t.hooks.on(
      "turn.willStart",
      async () => {
        atHook = [...t.emitted]
        await never.promise
      },
      plugin,
    )
    t.submit("x")
    await t.until("the hook", () => atHook.length > 0)
    await t.until("the active", () => t.count("active") === 1)
    // The emit came before the hook, and the delivery did not wait for it.
    expect(atHook).toEqual(["active"])
    expect(t.log).toEqual(["active:1"])
    t.stdin.send(ESC)
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "idle:1"])
    expect(t.sends()).toBe(0)
    never.resolve()
    await t.stop()
    expectPairs(t, 1)
  })

  it("ESC during the run", async () => {
    const t = await start({
      send: (_call, opts) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          )
        }),
    })
    t.submit("x")
    await t.until("the request", () => t.sends() === 1)
    t.stdin.send(ESC)
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "turn.aborted", "idle:1"])
    await t.stop()
    expectPairs(t, 1)
  })

  it("a throw in the run", async () => {
    const t = await start({
      wrap: (session) =>
        override(session, {
          // biome-ignore lint/correctness/useYield: it throws before a yield
          async *run() {
            throw new Error("boom")
          },
        }),
    })
    t.submit("x")
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "idle:1"])
    await t.stop()
    expectPairs(t, 1)
  })

  it("an injected turn", async () => {
    const t = await start()
    t.inject("ping", "cron:1")
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "turn.didEnd", "idle:1"])
    await t.stop()
    expectPairs(t, 1)
  })

  it("two queued turns give two pairs", async () => {
    const t = await start()
    t.inject("one", "cron:1")
    t.inject("two", "cron:2")
    await t.ends(2)
    await t.stop()
    expectPairs(t, 2)
  })

  it("a /compact", async () => {
    const t = await start()
    const compact = holdCompact(t)
    t.submit("x")
    await t.ends(1)
    t.submit("/compact")
    await t.until("the compact", () => compact.count === 1)
    await Bun.sleep(60)
    expect(t.log.slice(3)).toEqual(["active:2"])
    expect(t.session.agentCore().compacting).toBe(true)
    compact.release()
    await t.ends(2)
    await t.stop()
    expectPairs(t, 2)
  })

  it("a context recovery: the failed turn, the compact and the retry are one pair each", async () => {
    const gate = Promise.withResolvers<void>()
    let runs = 0
    let compacts = 0
    const t = await start({
      wrap: (session) =>
        override(session, {
          history: () => [{ role: "user", content: [{ type: "text", text: "x" }] }],
          async *run(text: string, opts?: Parameters<InteractiveSession["run"]>[1]) {
            if (++runs === 1) throw new Error("context_length_exceeded")
            return yield* session.run(text, opts)
          },
          compact: async () => {
            compacts++
            await gate.promise
            return { reason: "exceeded", kind: "local", messagesBefore: 2, messagesAfter: 1 }
          },
        }),
    })
    t.submit("x")
    await t.until("the recovery compact", () => compacts === 1)
    await t.until("its active", () => t.count("active") === 2)
    expect(t.log).toEqual(["active:1", "idle:1", "active:2"])
    gate.resolve()
    await t.ends(3)
    expect(runs).toBe(2)
    expect(t.log.slice(3)).toEqual(["idle:2", "active:3", "turn.didEnd", "idle:3"])
    await t.stop()
    expectPairs(t, 3)
  })

  it("a compact that core holds at the end of a turn keeps the work active", async () => {
    const reply = Promise.withResolvers<void>()
    const t = await start({ send: () => reply.promise })
    const held = holdCompact(t)
    t.submit("x")
    await t.until("the request", () => t.sends() === 1)
    // A request during a turn step waits for the turn end (core `compact-job.ts`).
    const compact = t.session.agentCore().compact({ reason: "auto" })
    reply.resolve()
    await t.until("the compact", () => held.count === 1)
    await Bun.sleep(60)
    // The REPL closed the turn, but the core still compacts.
    expect(t.editor.fsmStateForTest().kind).toBe("idle")
    expect(t.session.agentCore().compacting).toBe(true)
    expect(t.log).toEqual(["active:1", "turn.didEnd"])
    held.release()
    await compact
    await t.ends(1)
    expect(t.log).toEqual(["active:1", "turn.didEnd", "idle:1"])
    await t.stop()
    expectPairs(t, 1)
  })

  it("a prompt that waits for that compact starts its own work after it", async () => {
    const reply = Promise.withResolvers<void>()
    const t = await start({ send: () => reply.promise })
    const held = holdCompact(t)
    t.submit("x")
    await t.until("the request", () => t.sends() === 1)
    const compact = t.session.agentCore().compact({ reason: "auto" })
    reply.resolve()
    await t.until("the compact", () => held.count === 1)
    t.submit("y")
    await Bun.sleep(60)
    expect(t.sends()).toBe(1)
    expect(t.log).toEqual(["active:1", "turn.didEnd"])
    held.release()
    await compact
    await t.until("the second turn", () => t.sends() === 2)
    await t.until("its end", () => t.count("idle") === t.count("active"))
    await Bun.sleep(60)
    await t.stop()
    expect(t.log.filter((e) => e === "turn.didEnd")).toHaveLength(2)
    expectPairs(t, 2)
  })
})

/** The real session with some methods changed. */
function override(session: InteractiveSession, methods: object): ReplAgentLike {
  return new Proxy(session, {
    get(target, prop) {
      if (Object.hasOwn(methods, prop)) return Reflect.get(methods, prop)
      const v = Reflect.get(target, prop, target)
      return typeof v === "function" ? v.bind(target) : v
    },
  }) as unknown as ReplAgentLike
}
