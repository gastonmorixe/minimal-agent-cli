/**
 * The live-area REPL holds while a compact job runs: no turn starts, and
 * prompts, injects and slash commands queue FIFO and run after the job.
 *
 * @module repl-live-area.compact-gate.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { rmSync } from "node:fs"
import { join } from "node:path"
import type { CompactStats } from "@minimal-agent/core/host/compact-contract"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { queueFilePath } from "@minimal-agent/core/host/queue-store"
import { GLOBAL_STATUS_BUS, StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"
import { registerCompactHostCommand } from "./commands/compact.ts"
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
  write(_chunk: string | Uint8Array): boolean {
    return true
  }
}

const sids: string[] = []
afterEach(() => {
  for (const sid of sids) rmSync(queueFilePath(sid), { force: true })
  sids.length = 0
})

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms))

const STATS: CompactStats = {
  reason: "manual",
  kind: "local",
  messagesBefore: 4,
  messagesAfter: 1,
} as CompactStats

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

/** A REPL with a slow `compact()` that the test releases. */
async function startRepl(opts: { registered: boolean; globalStatus?: boolean }) {
  const sid = `ma-cgate-${randomUUID()}`
  sids.push(sid)
  const order: string[] = []
  const releases: Array<() => void> = []
  const missing = join(process.cwd(), "tmp", `no-plugins-${randomUUID()}`)
  const loader = await PluginLoader.load({
    bus: new EventBus(),
    sessionId: sid,
    embeddedDir: missing,
    roots: { project: [join(missing, "plugins")] },
    logger: () => {},
  })
  const agent: ReplAgentLike = {
    pluginLoader: () => loader,
    async *run(text: string) {
      order.push(`run:${text}`)
      yield "ok\n"
      return { blocks: [], text: "ok\n", stopReason: "end_turn" } as never
    },
    compact: () => {
      order.push("compact:start")
      return new Promise((resolve) => {
        releases.push(() => {
          order.push("compact:end")
          resolve(STATS)
        })
      })
    },
  }
  if (opts.registered) registerCompactHostCommand(loader, agent)
  loader.registerHostCommand(probeCommand(order))
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  // The CLI passes no status bus: the REPL and `/compact` use the global one.
  const statusBus = opts.globalStatus ? GLOBAL_STATUS_BUS : new StatusBus()
  if (opts.globalStatus) GLOBAL_STATUS_BUS.reset()
  const compositor = new Compositor({ output: output as never })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "> ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as never,
    output: output as never,
  })
  const repl = runRepl(agent, {
    output: output as never,
    statusBus,
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId: sid,
  })
  await tick(20)
  const type = (line: string) => {
    stdin.send(line)
    stdin.send("\r")
  }
  const inject = (text: string) => loader.bus().emit("prompt.inject", { text })
  const release = async () => {
    releases.shift()?.()
    await tick(60)
  }
  const quit = async () => {
    while (releases.length > 0) await release()
    stdin.send("\x03")
    stdin.send("\x03")
    await repl
  }
  return { order, statusBus, type, inject, release, quit }
}

for (const registered of [true, false]) {
  const path = registered ? "registry /compact" : "fallback /compact"
  describe(`live REPL compact gate (${path})`, () => {
    it("starts no turn while the compact runs, then drains prompts and injects in order", async () => {
      const r = await startRepl({ registered })
      r.type("/compact")
      await tick()
      r.type("hello")
      r.inject("ping")
      await tick(80)
      expect(r.order).toEqual(["compact:start"])
      await r.release()
      expect(r.order).toEqual(["compact:start", "compact:end", "run:hello", "run:ping"])
      await r.quit()
    })

    it("queues a slash command FIFO with the prompts", async () => {
      const r = await startRepl({ registered })
      r.type("/compact")
      await tick()
      r.type("a")
      r.type("/probe")
      r.type("b")
      await tick(80)
      expect(r.order).toEqual(["compact:start"])
      await r.release()
      expect(r.order).toEqual(["compact:start", "compact:end", "run:a", "cmd:probe", "run:b"])
      await r.quit()
    })

    it("queues a second /compact and runs it after the first", async () => {
      const r = await startRepl({ registered })
      r.type("/compact")
      await tick()
      r.type("/compact")
      await tick(80)
      expect(r.order).toEqual(["compact:start"])
      await r.release()
      expect(r.order).toEqual(["compact:start", "compact:end", "compact:start"])
      await r.release()
      expect(r.order).toEqual(["compact:start", "compact:end", "compact:start", "compact:end"])
      await r.quit()
    })

    it("the status row shows the queued count (one row on the global bus)", async () => {
      const r = await startRepl({ registered, globalStatus: true })
      r.type("/compact")
      await tick()
      expect(r.statusBus.current()).toBe("Compacting context")
      r.type("x")
      r.type("y")
      await tick()
      expect(r.statusBus.current()).toBe("Compacting context · 2 queued")
      await r.release()
      expect(r.statusBus.current()).toBeNull()
      await r.quit()
    })
  })
}
