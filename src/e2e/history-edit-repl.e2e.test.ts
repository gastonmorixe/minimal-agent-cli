import { afterEach, describe, expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { loadQueue } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { EditorController } from "../editor-controller.ts"
import { type ReplAgentLike, runRepl } from "../repl.ts"
import { Compositor } from "../ui/compositor.ts"

class Input extends EventEmitter {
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
class Output {
  isTTY = true
  columns = 80
  rows = 24
  chunks: string[] = []
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))
    return true
  }
  text(): string {
    return this.chunks.join("")
  }
}

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true })))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("history edit live-area command bridge", () => {
  test("preloads strict history, clears queue, then expands only after reset", async () => {
    const root = mkdtempSync(join(tmpdir(), "ma-history-edit-e2e-"))
    roots.push(root)
    const sessions = join(root, "sessions")
    const sid = "history-edit-e2e"
    const store = SessionStore.open({
      sid,
      model: "test",
      cwd: root,
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "t",
      dir: sessions,
    })
    store.appendUser("keep")
    store.appendAssistant([{ type: "text", text: "kept reply" }], "end_turn")
    const target = store.appendUser("replace me")
    store.appendAssistant([{ type: "text", text: "dropped reply" }], "end_turn")
    store.appendUser("dropped future")

    const pluginDir = join(root, "plugins", "history-edit")
    mkdirSync(pluginDir, { recursive: true })
    await Bun.write(
      join(pluginDir, "manifest.json"),
      JSON.stringify({
        id: "history-edit",
        name: "history-edit",
        version: "0.1.0",
        description: "test",
        capabilities: ["sessions:write"],
        headless: {
          commands: [
            {
              name: "history-edit",
              summary: "test",
              handler: { type: "module", path: "./cmd.ts" },
            },
          ],
        },
      }),
    )
    const replacement = "replacement\nRAWREF\nsecond\x1b[2J line"
    await Bun.write(
      join(pluginDir, "cmd.ts"),
      `export default async (ctx) => {
      if (ctx.argv !== "commit 17") return { kind: "none" }
      const begun = await ctx.host.sessionsWrite.beginHistoryEdit({ targetUserId: ${JSON.stringify(target)} })
      if (!begun.ok) return { kind: "error", message: begun.message }
      const committed = await ctx.host.sessionsWrite.commitHistoryEdit({ targetUserId: ${JSON.stringify(target)}, backupSid: begun.backupSid })
      if (!committed.ok) return { kind: "error", message: committed.message }
      return { kind: "expand", prompt: ${JSON.stringify(replacement)} }
    }`,
    )

    const bus = new EventBus()
    const acknowledgements: unknown[] = []
    bus.on("history.edit.expanded", ({ payload }) => {
      acknowledgements.push(payload)
    })
    const loader = await PluginLoader.load({
      bus,
      sessionId: sid,
      embeddedDir: root,
      roots: { project: [join(root, ".agents", "minimal-agent", "plugins")] },
      hostOptions: { sessionsDir: sessions },
      logger: () => {},
    })
    const replaced: unknown[] = []
    const runs: Array<{ text: string; history: unknown[] }> = []
    const agent: ReplAgentLike = {
      pluginLoader: () => loader,
      agentCore: () =>
        ({
          replaceMessages: (messages: unknown[]) => replaced.push(messages),
          history: () => replaced.at(-1) ?? [],
        }) as any,
      async *run(text: string) {
        runs.push({ text, history: (replaced.at(-1) as unknown[] | undefined) ?? [] })
        yield "ok"
        return {} as never
      },
    }
    const stdin = new Input()
    const output = new Output()
    const compositor = new Compositor({ output: output as any })
    const stream: string[] = []
    const write = compositor.writeStream.bind(compositor)
    compositor.writeStream = (text) => {
      stream.push(text)
      return write(text)
    }
    const editor = new EditorController({
      spanSource: (line) => (line === "RAWREF" ? [{ start: 0, end: 6, label: "[paste]" }] : []),
      exitFn: () => {},
      prompt: "❯ ",
      continuationPrompt: "  ",
      compositor,
      stdin: stdin as any,
      output: output as any,
    })
    const repl = runRepl(agent, {
      useLiveArea: true,
      compositor,
      editor,
      output: output as any,
      statusBus: new StatusBus(),
      statusRenderer: null,
      sessionId: sid,
      sessionsDir: sessions,
    })
    await wait(30)
    // Startup drains restored prompts. Queue this one while the edit owns history.
    const submitted: string[] = []
    bus.on<{ text: string }>("prompt.submitted", ({ payload }) => {
      submitted.push(payload.text)
    })
    bus.emit("command.run", { line: "/history-edit commit 17" })
    bus.emit("prompt.inject", { text: "queued future", source: "test" })
    await wait(100)
    expect(submitted[0]).toBe("queued future")
    stdin.send("\x03")
    stdin.send("\x03")
    await repl

    expect(replaced).toHaveLength(1)
    expect(JSON.stringify(replaced[0])).toContain("keep")
    expect(JSON.stringify(replaced[0])).not.toContain("replace me")
    expect(JSON.stringify(replaced[0])).not.toContain("dropped future")
    expect(runs.map((run) => run.text)).toEqual([replacement])
    expect(runs[0]?.history).toEqual(replaced[0] as unknown[])
    expect(loadQueue(sid, sessions)).toEqual([])
    expect(output.text()).toContain(`--resume ${sid}-backup-01`)
    const transcript = stream.join("")
    expect(transcript).toMatch(/Conversation rewound.*replacement\n  \[paste\]\n  second line.*ok/s)
    expect(transcript.match(/replacement/g)).toHaveLength(1)
    expect(transcript).not.toContain("/history-edit")
    expect(transcript).not.toContain("RAWREF")
    expect(transcript).not.toContain("\x1b[2J")
    expect(acknowledgements).toEqual([{ prompt: replacement, token: 17 }])
  })
})
