/**
 * The live REPL for the rewind tests: the real loop, the real editor, the real
 * loader and bus. The agent and the `history-edit` command are fakes, and the
 * command calls the rewind host as the core provider does.
 *
 * @module repl-live-area.rewind.fixtures
 */

import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { loadQueue, QueueStore } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { UserRecordOrigin } from "@minimal-agent/core/host-kit/session-store"
import type { InputQueuePort } from "@minimal-agent/core/sdk/ports"
import { EditorController } from "./editor-controller.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { Compositor } from "./ui/compositor.ts"

class FakeInput extends EventEmitter {
  isTTY = true
  setEncoding(): this {
    return this
  }
  resume(): this {
    return this
  }
  pause(): this {
    return this
  }
  setRawMode(): this {
    return this
  }
  send(text: string): void {
    this.emit("data", text)
  }
}

class FakeOutput {
  isTTY = true
  columns = 100
  rows = 30
  write(): boolean {
    return true
  }
}

/** One `agent.run` call of the fake agent. It waits for `finish` or the abort. */
export interface FakeRun {
  text: string
  origin: UserRecordOrigin | undefined
  queue: InputQueuePort | undefined
  finish(): void
  fail(err: unknown): void
}

type Handler = Parameters<PluginLoader["setRewindHandler"]>[0]

/** Options of {@link startRepl}. */
export interface StartOptions {
  /** The switch of the new rewind flow. Default true. */
  on?: boolean
  /** The write of the act fails after the host check. */
  failWrite?: boolean
  isStale?: () => boolean
  /** The rows of the queue file at the start. */
  saved?: ReplQueueItem[]
  /** The wait for the second `Esc`. Default 0: no wait. */
  doubleEscapeMs?: number
  /** Let the fake agent recover with model text that differs from the typed text. */
  recovery?: { progress?: boolean; onCompact?(): void }
  /** A real session in place of the fake agent. It gets the loader and the sessions folder. */
  agent?: (loader: PluginLoader, sessionsDir: string, sid: string) => Promise<ReplAgentLike>
}

export const settle = (ms = 40): Promise<void> => Bun.sleep(ms)

/** Wait until `check` is true. */
export async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timeout: ${check}`)
    await Bun.sleep(5)
  }
}

/** Start the REPL. Call `stop` at the end of the test. */
export async function startRepl(o: StartOptions = {}) {
  const savedFlag = process.env.MINIMAL_AGENT_REWIND_UX
  process.env.MINIMAL_AGENT_REWIND_UX = o.on === false ? "0" : "1"
  const root = mkdtempSync(join(tmpdir(), "cli-rewind-loop-"))
  const sid = `rewind-${randomUUID()}`
  const bus = new EventBus()
  const loader = await PluginLoader.load({
    bus,
    sessionId: sid,
    embeddedDir: join(root, "none"),
    roots: { project: [join(root, "none", "plugins")] },
    logger: () => {},
  })
  if (o.saved) {
    new QueueStore(sid, { dir: root }).save(o.saved)
    await until(() => loadQueue(sid, root).length === o.saved?.length)
  }
  const handlers: Handler[] = []
  const install = loader.setRewindHandler.bind(loader)
  loader.setRewindHandler = (handler) => {
    handlers.push(handler)
    install(handler)
  }
  const log: string[] = []
  loader.registerHostCommand({
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name: "history-edit",
      summary: "test",
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async (ctx: { argv: string }) => {
      const kind = ctx.argv.startsWith("undo") ? "undo" : "rewind"
      const mode = /\sstop(\s|$)/.test(ctx.argv) ? "stop" : "send"
      try {
        handlers[0]?.beforeWrite({ kind } as never)
        if (o.failWrite) throw new Error("write failed")
        await handlers[0]?.afterWrite({ kind, mode, modelMessages: [] } as never)
      } catch (err) {
        log.push(`refused:${(err as { code?: string }).code ?? "write"}`)
        return { kind: "none" }
      }
      log.push("act")
      return kind === "rewind" && mode === "send"
        ? { kind: "expand", prompt: "replacement" }
        : { kind: "none" }
    },
  } as never)

  const runs: FakeRun[] = []
  let staleCalls = 0
  const fake: ReplAgentLike = {
    pluginLoader: () => loader,
    agentCore: () =>
      ({
        replaceMessages: () => log.push("replace"),
        addSessionContext: () => {},
        history: () => [],
      }) as never,
    rollbackPendingTurn: () => false,
    notePreviousTurnAborted: () => void log.push("noteAborted"),
    isSessionStale: () => {
      staleCalls++
      return o.isStale?.() ?? false
    },
    ...(o.recovery && {
      history: () => [{ role: "user" as const, content: "expanded" }],
      compact: async () => {
        o.recovery?.onCompact?.()
        return { reason: "exceeded", kind: "local", messagesBefore: 4, messagesAfter: 1 } as const
      },
    }),
    async *run(text, opts) {
      if (o.recovery?.progress) await opts?.onEvent?.({ type: "tool_result" } as never, {} as never)
      const gate = Promise.withResolvers<void>()
      const aborted = () => gate.reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
      opts?.signal?.addEventListener("abort", aborted)
      runs.push({
        text,
        origin: opts?.origin,
        queue: opts?.inputQueue,
        finish: gate.resolve,
        fail: gate.reject,
      })
      await gate.promise
      yield "ok\n"
      return {} as never
    },
  }
  const agent = o.agent ? await o.agent(loader, root, sid) : fake

  const stdin = new FakeInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as never })
  const writes: string[] = []
  const write = compositor.writeStream.bind(compositor)
  compositor.writeStream = (chunk) => {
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
    doubleEscapeMs: o.doubleEscapeMs ?? 0,
    hooks: loader.hooks(),
  })
  let band: string[] = []
  const decorate = editor.setDecorationLines.bind(editor)
  editor.setDecorationLines = (lines) => {
    band = lines.map((line) => Bun.stripANSI(line))
    decorate(lines)
  }
  let footer: string[] = []
  const setFooter = editor.setFooterLines.bind(editor)
  editor.setFooterLines = (lines) => {
    footer = lines.map((line) => Bun.stripANSI(line))
    setFooter(lines)
  }
  const repl = runRepl(agent, {
    output: output as never,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: sid,
    sessionsDir: root,
  })
  await settle(20)
  let stopping = false
  return {
    bus,
    loader,
    editor,
    stdin,
    runs,
    log,
    handlers,
    root,
    sid,
    band: () => band.join("\n"),
    footer: () => footer.join("\n"),
    /** A plugin payload on an `editor.*` channel. */
    emit: (channel: string, payload: object) => loader.hooks().emitSync(channel, payload),
    screen: () => Bun.stripANSI(writes.join("")),
    buffer: () => editor.buffer().toString(),
    staleCalls: () => staleCalls,
    submit(text: string) {
      stdin.send(text)
      stdin.send("\r")
    },
    report(text: string, source = "subagent:A1") {
      bus.emit("prompt.inject", { text, source })
    },
    /** The plugin sends a command line with no editor submit. */
    command(line: string) {
      bus.emit("command.run", { line })
    },
    async stop() {
      if (stopping) return
      stopping = true
      editor.emit("cancel")
      for (const run of runs) run.finish()
      await repl
      if (savedFlag === undefined) delete process.env.MINIMAL_AGENT_REWIND_UX
      else process.env.MINIMAL_AGENT_REWIND_UX = savedFlag
      await settle(20)
      rmSync(root, { recursive: true, force: true })
    },
  }
}
