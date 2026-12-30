/**
 * ESC while the `turn.willStart` hooks run. The prompt has left the queue, the
 * turn is not open in the old code, so ESC did nothing. These tests use the
 * real editor, the real REPL and the global abort bus. The agent and the hook
 * chain are fakes.
 *
 * @module repl-live-area.early-abort.test
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { QueueStore, queueFilePath } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"
import { AbortBus, abortBus } from "./bus/abort-bus.ts"
import { EditorController } from "./editor-controller.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { createTurnRecords } from "./repl-turn-record.ts"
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

const ESC = "\x1b[27u"
const sids: string[] = []
afterEach(() => {
  for (const sid of sids) rmSync(queueFilePath(sid), { force: true })
  sids.length = 0
})

async function until(check: () => boolean, ms = 300): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error("timeout")
    await Bun.sleep(5)
  }
}

const settle = (ms = 40) => Bun.sleep(ms)

/** One call of the fake `turn.willStart` chain. */
interface ChainCall {
  text: string
  signal: AbortSignal | undefined
  /** Finish this call as a hook would, with a changed text. */
  release(text?: string): void
}

interface ChainOpts {
  /** A chain that ends at once with this rewrite, no waiting. */
  rewrite?: (text: string) => string
  /** False: the chain ignores an abort (a sync listener does, in the real bus). */
  resolveOnAbort?: boolean
  /** The text of the value that the chain returns when it ends on an abort. */
  abortText?: string
}

/** A host command that records its run in `order`. */
function probeCommand(order: string[]): ResolvedCommand {
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name: "probe",
      summary: "test probe",
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async () => {
      order.push("cmd:probe")
      return { kind: "none" }
    },
  }
}

/** A host command that expands to a prompt. Its dispatch waits for `gate`. */
function expandCommand(order: string[], gate: Promise<void>): ResolvedCommand {
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name: "expand",
      summary: "test expand",
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async () => {
      order.push("cmd:expand")
      await gate
      return { kind: "expand", prompt: "EXPANDED" }
    },
  }
}

async function realLoader(sid: string): Promise<PluginLoader> {
  const missing = join(process.cwd(), "tmp", `no-plugins-${randomUUID()}`)
  return await PluginLoader.load({
    bus: new EventBus(),
    sessionId: sid,
    embeddedDir: missing,
    roots: { project: [join(missing, "plugins")] },
    logger: () => {},
  })
}

/** A plugin-less loader whose `turn.willStart` chain waits for the test. */
async function slowLoader(sid: string, calls: ChainCall[], opts: ChainOpts): Promise<PluginLoader> {
  const real = await realLoader(sid)
  const hooks = real.hooks()
  const fakeHooks = new Proxy(hooks, {
    get(target, prop, receiver) {
      if (prop === "emitChain") {
        return (channel: string, payload: { text: string }, o?: { signal?: AbortSignal }) => {
          if (channel !== "turn.willStart") {
            return (target.emitChain as any)(channel, payload, o)
          }
          return new Promise((resolve) => {
            const done = (text: string) =>
              resolve({ payload: { ...payload, text }, halted: false, additionalContext: [] })
            const call: ChainCall = {
              text: payload.text,
              signal: o?.signal,
              release: (text) => done(text ?? payload.text),
            }
            calls.push(call)
            if (opts.rewrite) return done(opts.rewrite(payload.text))
            // The real bus ends at once with a VALUE when the signal aborts.
            if (opts.resolveOnAbort !== false) {
              o?.signal?.addEventListener("abort", () => done(opts.abortText ?? payload.text), {
                once: true,
              })
            }
          })
        }
      }
      const v = Reflect.get(target, prop, receiver)
      return typeof v === "function" ? v.bind(target) : v
    },
  })
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "hooks") return () => fakeHooks
      const v = Reflect.get(target, prop, receiver)
      return typeof v === "function" ? v.bind(target) : v
    },
  })
}

interface Run {
  text: string
  signal: AbortSignal | undefined
}

type EditHandler = Parameters<PluginLoader["setHistoryEditCommitHandler"]>[0]

interface StartOpts extends ChainOpts {
  /** Stand in for the provider between preflight and the durable cut. */
  commit?: (handler: EditHandler) => Promise<void>
  /** Use the real hook bus of the loader, not the fake chain. */
  real?: boolean
  /** The `/expand` command waits for `openExpand()` before it gives its prompt. */
  holdExpand?: boolean
  /** The body of the fake `agent.run`. */
  run?: (text: string, signal: AbortSignal | undefined) => Promise<void>
}

/** Start the REPL with a slow chain. */
async function start(o: StartOpts = {}) {
  const sid = `ma-early-${randomUUID()}`
  sids.push(sid)
  const calls: ChainCall[] = []
  const runs: Run[] = []
  const order: string[] = []
  const compacts: Array<() => void> = []
  const loader = o.real ? await realLoader(sid) : await slowLoader(sid, calls, o)
  loader.registerHostCommand(probeCommand(order))
  let openExpand: () => void = () => {}
  const expandGate = o.holdExpand
    ? new Promise<void>((resolve) => {
        openExpand = resolve
      })
    : Promise.resolve()
  loader.registerHostCommand(expandCommand(order, expandGate))
  if (o.commit) {
    const commit = o.commit
    let handler: EditHandler
    loader.setHistoryEditCommitHandler = (h) => {
      handler = h
    }
    const cmd = probeCommand(order)
    loader.registerHostCommand({
      ...cmd,
      spec: { ...cmd.spec, name: "history-edit" },
      invoke: async () => {
        try {
          await commit(handler)
          return { kind: "expand", prompt: "edited\nreplacement" }
        } catch (err) {
          return { kind: "error", message: String(err) }
        } finally {
          order.push("commit settled")
        }
      },
    })
  }
  const agent: ReplAgentLike & { rollbackPendingTurn?: () => boolean } = {
    pluginLoader: () => loader,
    ...(o.commit
      ? { agentCore: () => ({ replaceMessages: () => order.push("reset") }) as never }
      : {}),
    rollbackPendingTurn: () => false,
    compact: () =>
      new Promise((resolve) => {
        order.push("compact:start")
        compacts.push(() => resolve({ reason: "manual", kind: "local" } as never))
      }),
    async *run(text: string, opts?: { signal?: AbortSignal }) {
      runs.push({ text, signal: opts?.signal })
      await o.run?.(text, opts?.signal)
      yield "ok\n"
      return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
    },
  }
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as never })
  const writes: string[] = []
  const write = compositor.writeStream.bind(compositor)
  compositor.writeStream = (chunk: string) => {
    writes.push(chunk)
    return write(chunk)
  }
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as never,
    output: output as never,
    doubleEscapeMs: 0,
  })
  const repl = runRepl(agent, {
    output: output as never,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: sid,
  })
  await settle(20)
  const submit = (text: string) => {
    stdin.send(text)
    stdin.send("\r")
  }
  return {
    calls,
    runs,
    order,
    loader,
    editor,
    stdin,
    writes,
    submit,
    buffer: () => editor.buffer().toString(),
    echoes: () => stripAnsi(writes.join("")).match(/ABORTED/g)?.length ?? 0,
    async stop() {
      for (const c of calls) c.release()
      for (const c of compacts.splice(0)) c()
      await settle()
      editor.emit("cancel")
      await repl
    },
    releaseCompact: () => compacts.shift()?.(),
    openExpand: () => openExpand(),
    sid,
  }
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI escapes
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")

describe("rewind and live turn ordering", () => {
  const target = { targetUserId: "prompt", backupSid: "backup" }
  const prepare = (h: EditHandler) => h.beforeCommit({ ...target, modelMessages: [] })
  const finish = (h: EditHandler) => h.afterCommit({ ...target, droppedRecordCount: 1 })
  const commit = async (h: EditHandler) => {
    await prepare(h)
    await finish(h)
  }

  it("rejects the cut before mutation while a reply streams and keeps the draft", async () => {
    const stream = Promise.withResolvers<void>()
    let cuts = 0
    const t = await start({
      rewrite: (text) => text,
      run: () => stream.promise,
      commit: async (h) => {
        await prepare(h)
        cuts++
        await finish(h)
      },
    })
    try {
      t.submit("active")
      await until(() => t.calls.length === 1)
      t.calls[0]?.release()
      await until(() => t.runs.length === 1)
      t.editor.setBuffer("revised draft")
      t.loader.bus().emit("command.run", { line: "/history-edit commit 17" })
      await until(() => t.order.includes("commit settled"))
      expect(cuts).toBe(0)
      expect(t.order).not.toContain("reset")
      expect(t.writes.join("")).toContain("Wait for the current turn")
      expect(t.buffer()).toBe("revised draft")
    } finally {
      stream.resolve()
      await t.stop()
    }
  })

  it("blocks dequeue during the cut and releases it even without afterCommit", async () => {
    const cut = Promise.withResolvers<void>()
    const prepared = Promise.withResolvers<void>()
    const t = await start({
      commit: async (h) => {
        await prepare(h)
        prepared.resolve()
        await cut.promise
        throw new Error("write failed")
      },
    })
    try {
      t.loader.bus().emit("command.run", { line: "/history-edit commit 17" })
      await prepared.promise
      t.submit("next")
      await settle()
      expect(t.calls).toHaveLength(0)
      cut.resolve()
      await until(() => t.calls.length === 1)
      expect(t.calls[0]?.text).toBe("next")
      expect(t.order).not.toContain("reset")
    } finally {
      cut.resolve()
      await t.stop()
    }
  })

  it("a missing preflight does not stall the next turn", async () => {
    const t = await start({
      commit: async () => {
        throw new Error("no handler")
      },
    })
    try {
      t.loader.bus().emit("command.run", { line: "/history-edit commit 17" })
      await until(() => t.order.includes("commit settled"))
      t.submit("next")
      await until(() => t.calls.length === 1)
      expect(t.calls[0]?.text).toBe("next")
    } finally {
      await t.stop()
    }
  })

  it.each([
    ["/history-edit commit 17", "edited\nreplacement\ndraft"],
    ["/expand", "draft"],
  ])("ESC before run restores only user input for %s", async (line, expected) => {
    const t = await start({ commit })
    try {
      t.loader.bus().emit("command.run", { line })
      await until(() => t.calls.length === 1)
      t.editor.setBuffer("draft")
      t.stdin.send(ESC)
      await until(() => t.echoes() === 1)
      expect(t.runs).toEqual([])
      expect(t.buffer()).toBe(expected)
      expect(t.editor.fsmStateForTest().kind).toBe("idle")
    } finally {
      await t.stop()
    }
  })
})

describe("ESC during a slow turn.willStart hook", () => {
  it("ESC during a slow turn.willStart hook stops the turn before the model request", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.stdin.send(ESC)
    await settle()
    // The hook finishes late. A stopped turn must not reach the model.
    t.calls[0]?.release("x")
    await settle()
    expect(t.runs).toEqual([])
    expect(t.calls[0]?.signal?.aborted).toBe(true)
    expect(t.echoes()).toBe(1)
    expect(t.buffer()).toBe("x")
    expect(abortBus.isTurnInFlight()).toBe(false)
    expect(t.editor.fsmStateForTest().kind).toBe("idle")
    await t.stop()
  })

  it("a normal turn right after that abort works, and a late hook result does not change it", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.stdin.send(ESC)
    await settle()
    expect(t.buffer()).toBe("x")
    t.editor.setBuffer("")
    t.submit("y")
    await until(() => t.calls.length === 2)
    // The first hook ends late, while the second turn waits for its own chain.
    t.calls[0]?.release("CHANGED")
    await settle()
    expect(t.runs).toEqual([])
    expect(t.calls[1]?.signal?.aborted).toBe(false)
    t.calls[1]?.release("y")
    await until(() => t.runs.length === 1)
    expect(t.runs.map((r) => r.text)).toEqual(["y"])
    expect(t.runs[0]?.signal?.aborted).toBe(false)
    expect(t.echoes()).toBe(1)
    await t.stop()
  })

  it("a chain that ignores the abort: the turn stops when it returns, and the next turn is clean", async () => {
    const t = await start({ resolveOnAbort: false })
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.stdin.send(ESC)
    await settle()
    // This chain ignores the abort. Its late result has a changed text.
    t.calls[0]?.release("CHANGED")
    await settle()
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("x")
    t.editor.setBuffer("")
    t.submit("y")
    await until(() => t.calls.length === 2)
    expect(t.calls[1]?.signal?.aborted).toBe(false)
    t.calls[1]?.release("y")
    await until(() => t.runs.length === 1)
    await settle()
    expect(t.runs.map((r) => r.text)).toEqual(["y"])
    expect(t.runs[0]?.signal?.aborted).toBe(false)
    expect(t.echoes()).toBe(1)
    await t.stop()
  })

  it("ESC with a queued command: it is not editor text, it stays queued and runs one time after the close", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.submit("/probe")
    await settle()
    // The command waits for the turn: it does not run in the hook time.
    expect(t.order).toEqual([])
    t.stdin.send(ESC)
    await settle()
    expect(t.buffer()).toBe("x")
    expect(t.order).toEqual(["cmd:probe"])
    expect(t.runs).toEqual([])
    await settle()
    expect(t.order).toEqual(["cmd:probe"])
    await t.stop()
  })

  it("a routed slash line during the chain is queued and does not start then", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.submit("/compact")
    await settle()
    expect(t.order).toEqual([])
    // The turn keeps its own controller: it is still the one in flight.
    expect(abortBus.isTurnInFlight()).toBe(true)
    expect(t.calls[0]?.signal?.aborted).toBe(false)
    t.stdin.send(ESC)
    await until(() => t.order.length === 1)
    expect(t.order).toEqual(["compact:start"])
    expect(t.calls[0]?.signal?.aborted).toBe(true)
    // The compact owns a new controller. It is not the aborted one of the turn.
    expect(abortBus.isTurnInFlight()).toBe(true)
    expect(t.buffer()).toBe("x")
    t.releaseCompact()
    await t.stop()
  })

  it("the unsent draft stays after a pre-run abort, and the typed text returns, not the hook text", async () => {
    const t = await start({ abortText: "CHANGED BY HOOK" })
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.stdin.send("draft")
    t.stdin.send(ESC)
    await settle()
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("x\ndraft")
    expect(stripAnsi(t.writes.join(""))).not.toContain("CHANGED BY HOOK")
    await t.stop()
  })

  it("a draft of three spaces stays after a pre-run abort, behind the typed text", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.stdin.send("   ")
    t.stdin.send(ESC)
    await settle()
    expect(t.buffer()).toBe("x\n   ")
    await t.stop()
  })

  it("a draft of three spaces stays alone when the aborted item is not typed text", async () => {
    const t = await start()
    t.loader.bus().emit("prompt.inject", { text: "inj", source: "cron:1" })
    await until(() => t.calls.length === 1)
    t.stdin.send("   ")
    t.stdin.send(ESC)
    await settle()
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("   ")
    await t.stop()
  })

  it("a mixed queue after an abort: typed prompts go to the editor, the others keep their place", async () => {
    const t = await start()
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.submit("typed2")
    t.submit("/probe")
    t.loader.bus().emit("prompt.inject", { text: "inj", source: "cron:1" })
    await settle()
    t.stdin.send(ESC)
    await until(() => t.calls.length === 2)
    // The command ran first, then the inject opened its own turn.
    expect(t.order).toEqual(["cmd:probe"])
    expect(t.calls[1]?.text).toBe("inj")
    expect(t.buffer()).toBe("1. x\n2. typed2")
    t.calls[1]?.release("inj")
    await until(() => t.runs.length === 1)
    expect(t.runs.map((r) => r.text)).toEqual(["inj"])
    expect(t.echoes()).toBe(1)
    await t.stop()
  })

  it("an abort during agent.run gives back the typed text and keeps a queued command out of the editor", async () => {
    let finish: (() => void) | null = null
    const t = await start({
      rewrite: (text) => `CHANGED ${text}`,
      run: (_text, signal) =>
        new Promise<void>((resolve, reject) => {
          finish = resolve
          signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          )
        }),
    })
    t.submit("x")
    await until(() => t.runs.length === 1)
    expect(t.runs[0]?.text).toBe("CHANGED x")
    // A compact holds the gate, so the next slash line is queued as a command.
    t.submit("/compact")
    await until(() => t.order.includes("compact:start"))
    t.submit("/probe")
    await settle()
    expect(t.order).toEqual(["compact:start"])
    t.stdin.send("draft")
    t.stdin.send(ESC)
    await settle()
    expect(t.buffer()).toBe("x\ndraft")
    expect(t.echoes()).toBe(1)
    t.releaseCompact()
    await until(() => t.order.length === 2)
    expect(t.order).toEqual(["compact:start", "cmd:probe"])
    expect(finish).not.toBeNull()
    await t.stop()
  })

  it("the chain runner gets a signal, and a lower listener does not run after the abort", async () => {
    const t = await start({ real: true })
    const seen: string[] = []
    let slowAbort: AbortSignal | undefined
    let letGo: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      letGo = resolve
    })
    const hooks = t.loader.hooks()
    hooks.on(
      "turn.willStart",
      async (_payload: unknown, ctx: { abort: AbortSignal }) => {
        seen.push("slow:start")
        slowAbort = ctx.abort
        await gate
        seen.push("slow:end")
      },
      { priority: 90, source: "test-slow", caller: "plugin" },
    )
    hooks.on(
      "turn.willStart",
      () => {
        seen.push("low")
      },
      { priority: 40, source: "test-low", caller: "plugin" },
    )
    t.submit("x")
    await until(() => seen.includes("slow:start"))
    expect(slowAbort?.aborted).toBe(false)
    t.stdin.send(ESC)
    await settle()
    expect(slowAbort?.aborted).toBe(true)
    letGo()
    await settle()
    expect(seen).toEqual(["slow:start", "slow:end"])
    expect(t.runs).toEqual([])
    expect(t.buffer()).toBe("x")
    await t.stop()
  })
})

describe("a queued command keeps its place when its result goes to the queue", () => {
  /** Put a slow hook, a queued `/expand`, an inject and then ESC in this order. */
  async function setup() {
    const t = await start({ holdExpand: true })
    t.submit("x")
    await until(() => t.calls.length === 1)
    t.submit("/expand")
    t.loader.bus().emit("prompt.inject", { text: "inj", source: "cron:1" })
    await settle()
    expect(t.order).toEqual([])
    t.stdin.send(ESC)
    await until(() => t.order.length === 1)
    return t
  }

  /** Release the fake chain call number `n` and wait for its turn to run. */
  async function finishCall(t: Awaited<ReturnType<typeof start>>, n: number) {
    await until(() => t.calls.length === n + 1)
    t.calls[n]?.release()
    await until(() => t.runs.length === n)
  }

  it("the output of the queued command runs before the inject that came after it", async () => {
    const t = await setup()
    t.openExpand()
    await finishCall(t, 1)
    await finishCall(t, 2)
    expect(t.calls.map((c) => c.text)).toEqual(["x", "EXPANDED", "inj"])
    expect(t.runs.map((r) => r.text)).toEqual(["EXPANDED", "inj"])
    await t.stop()
  })

  it("a prompt that the user submits during the dispatch goes to the end, the output to the front", async () => {
    const t = await setup()
    // The dispatch is in its await now. The editor holds "x", the aborted text.
    t.editor.setBuffer?.("")
    t.submit("later")
    await settle()
    t.openExpand()
    await finishCall(t, 1)
    await finishCall(t, 2)
    await finishCall(t, 3)
    expect(t.calls.map((c) => c.text)).toEqual(["x", "EXPANDED", "inj", "later"])
    await t.stop()
  })

  it("the queue is saved with the output of the command at the front", async () => {
    const saves: string[][] = []
    const spy = spyOn(QueueStore.prototype, "save").mockImplementation((queue) => {
      saves.push(queue.map((q) => q.text))
    })
    try {
      const t = await setup()
      t.openExpand()
      await finishCall(t, 1)
      expect(saves).toContainEqual(["EXPANDED", "inj"])
      await finishCall(t, 2)
      await t.stop()
    } finally {
      spy.mockRestore()
    }
  })
})

describe("turn records", () => {
  function make() {
    const bus = new AbortBus()
    const log: string[] = []
    const editor = {
      notifyTurnStart: () => log.push("start"),
      notifyTurnEnd: () => log.push("end"),
    }
    return { bus, log, turns: createTurnRecords({ abortBus: bus, editor }) }
  }
  const item = { text: "t", commitLines: [] }

  it("close(null) and a close of a stale record do nothing", () => {
    const { bus, log, turns } = make()
    expect(turns.close(null)).toBe(false)
    const a = turns.open(item)
    expect(turns.close(a)).toBe(true)
    expect(turns.close(a)).toBe(false)
    const b = turns.open(item)
    // The stale record of turn A must not close turn B.
    expect(turns.close(a)).toBe(false)
    expect(turns.current()).toBe(b)
    expect(bus.isTurnInFlight()).toBe(true)
    expect(log).toEqual(["start", "end", "start"])
    expect(turns.close(b)).toBe(true)
    expect(turns.current()).toBeNull()
    expect(bus.isTurnInFlight()).toBe(false)
  })

  it("open throws while a turn is open", () => {
    const { turns } = make()
    turns.open(item)
    expect(() => turns.open(item)).toThrow()
  })

  it("an abort marks only the open record, and keeps the mode-interrupt reason", () => {
    const { bus, turns } = make()
    const a = turns.open(item)
    bus.requestAbort({ kind: "programmatic", tag: "mode-interrupt" })
    expect(a.aborted).toBe(true)
    expect(a.modeInterrupt).toBe(true)
    turns.close(a)
    const b = turns.open(item)
    bus.requestAbort({ kind: "user-key", key: "Esc" })
    expect(b.aborted).toBe(true)
    expect(b.modeInterrupt).toBe(false)
    expect(a.modeInterrupt).toBe(true)
  })
})
