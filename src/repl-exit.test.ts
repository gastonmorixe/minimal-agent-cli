import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { abortBus } from "./bus/abort-bus.ts"
import { registerHostCommands } from "./commands/host-commands.ts"
import { FakeOutput, FakeTTYInput, make } from "./editor-controller.fixtures.ts"
import { EditorController, type EditorKeyPayload } from "./editor-controller.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

async function live(loader: PluginLoader | null = null) {
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as never })
  const exits: number[] = []
  const editor = new EditorController({
    prompt: "> ",
    continuationPrompt: "  ",
    stdin: stdin as never,
    output: output as never,
    compositor,
    hooks: loader?.hooks(),
    exitFn: (code) => void exits.push(code),
  })
  const events: string[] = []
  editor.on("quit", (reason) => events.push(`quit:${reason}`))
  editor.on("cancel", (reason) => events.push(`cancel:${reason}`))
  const calls: string[] = []
  const started = Promise.withResolvers<AbortSignal>()
  const release = Promise.withResolvers<void>()
  const agent: ReplAgentLike = {
    pluginLoader: () => loader,
    async *run(text, opts) {
      calls.push(text)
      if (text === "active" && opts?.signal) {
        started.resolve(opts.signal)
        opts.signal.addEventListener("abort", () => release.resolve(), { once: true })
        await release.promise
        opts.signal.throwIfAborted()
      }
      yield "ok"
      return { blocks: [], text: "ok", stopReason: "end_turn", outcome: "completed" }
    },
  }
  const done = runRepl(agent, {
    editor,
    compositor,
    useLiveArea: true,
    output,
    statusBus: new StatusBus(),
    statusRenderer: null,
  })
  await Bun.sleep(0)
  const close = async () => {
    release.resolve()
    if (!events.length) editor.emit("cancel")
    await done
  }
  return { stdin, output, editor, events, calls, exits, done, close, started: started.promise }
}

describe("direct terminal exit", () => {
  it("confirms once before the slash menu can dispatch Enter", async () => {
    const bus = new EventBus()
    const missing = join(process.cwd(), "tmp", "no-exit-plugins")
    const loader = await PluginLoader.load({
      bus,
      embeddedDir: missing,
      roots: { project: [join(missing, "plugins")] },
      logger: () => {},
    })
    registerHostCommands(loader, {} as never)
    // Match the slash menu: Enter consumes the buffer and emits command.run.
    const selections: string[] = []
    loader.hooks().on<EditorKeyPayload>(
      "editor.key",
      ({ key, buffer, result }) => {
        if (key === "ArrowDown") {
          result.halt = true
          return
        }
        if (key !== "Enter" || !buffer.startsWith("/ex")) return
        selections.push(buffer)
        result.halt = true
        result.buffer = ""
        bus.emit("command.run", { line: "/exit" })
      },
      { caller: "plugin" },
    )
    const s = await live(loader)
    try {
      s.stdin.send("/ex\r")
      bus.emit("prompt.inject", { text: "/quit", source: "test" })
      await Bun.sleep(0)
      expect(s.events).toEqual([])
      expect(s.output.text()).toContain("Type /exit")
      expect(s.output.text()).toContain("Type /quit")
      const picker = {
        title: "Commands",
        rows: [
          { id: "act:exit", label: "/exit" },
          { id: "act:other", label: "/other" },
        ],
        actions: [{ key: "Enter", verb: "run" }],
      }
      s.stdin.send("/exit")
      s.editor.setPickerView({ ...picker, selected: 0 })
      s.stdin.send("\x1b[B")
      s.editor.setPickerView({ ...picker, selected: 1 })
      s.stdin.send("\r")
      expect(s.events).toEqual([])
      // The picker for / is still visible when the next read includes Enter.
      s.stdin.send("/")
      s.editor.setPickerView({ ...picker, selected: 1 })
      s.stdin.send("exit\r")
      expect(selections).toEqual(["/ex", "/exit"])
      expect(s.events).toEqual(["quit:confirmed", "cancel:confirmed"])
      await s.done
      await Bun.sleep(0)
      expect(s.calls).toEqual([])
      expect(s.exits).toEqual([])
      expect(s.stdin.rawModes.at(-1)).toBe(false)
      expect(s.stdin.listenerCount("data")).toBe(0)
    } finally {
      await s.close()
    }
  })

  it("aborts an active turn and restores queued input without the quit command", async () => {
    const s = await live()
    try {
      s.stdin.send("active\r")
      const signal = await s.started
      s.stdin.send("later\r")
      s.stdin.send("/quit\r")
      expect(signal.aborted).toBe(true)
      expect(s.events).toEqual(["quit:confirmed", "cancel:confirmed"])
      await s.done
      expect(s.calls).toEqual(["active"])
      expect(s.editor.buffer().toString()).toContain("later")
      expect(s.editor.buffer().toString()).not.toContain("/quit")
      expect(abortBus.isTurnInFlight()).toBe(false)
      expect(s.stdin.rawModes.at(-1)).toBe(false)
    } finally {
      await s.close()
    }
  })

  it("leaves multiline input, modal Enter and history editing alone", () => {
    const { ctrl, stdin } = make()
    const events: string[] = []
    ctrl.on("cancel", () => events.push("cancel"))
    ctrl.on("submit", (text) => events.push(text))
    ctrl.start()
    try {
      stdin.send("\x1b[200~/exit\nmore\x1b[201~")
      stdin.send("\r")
      ctrl.openOverlay("review")
      ctrl.setBuffer("/quit")
      stdin.send("\r")
      ctrl.closeOverlay("review")
      ctrl.setCompletionSuppressed(true)
      stdin.send("/exit\r")
      expect(events).toEqual(["/exit\nmore", "/exit"])
    } finally {
      ctrl.stop()
    }
  })

  for (const command of ["/exit", "/quit"]) {
    it(`ends the fallback REPL on exact ${command} only`, async () => {
      const prompts = ["/quit now", "/exit\n", "/EXIT", " /quit", "/exiting"]
      const input = [...prompts, command, "after"]
      const calls: string[] = []
      const output = new FakeOutput()
      await runRepl(
        {
          pluginLoader: () => null,
          async *run(text) {
            calls.push(text)
            yield "ok"
            return { blocks: [], text: "ok", stopReason: "end_turn", outcome: "completed" }
          },
        },
        { input: { read: async () => input.shift() ?? null }, output, statusRenderer: null },
      )
      expect(calls).toEqual(prompts)
      expect(input).toEqual(["after"])
      expect(output.text()).toContain("Goodbye.")
    })
  }
})
