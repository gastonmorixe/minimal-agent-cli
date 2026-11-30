/**
 * Live-area REPL wiring of the mode-clear gesture: Backspace on an empty
 * prompt calls `ModeManager.setMode(null)` through the real
 * `EditorController`, and the mode subscription repaints the prompt. The
 * editor clock is injected, so a typing pace is deterministic.
 *
 * @module repl-live-area.mode-clear.test
 */

import { describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { ModeManager } from "@minimal-agent/core/host-kit/modes"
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

const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "")

/** Start the live-area REPL with a real ModeManager and EditorController. */
async function setup(initialMode: string | null) {
  let t = 10_000
  const modeManager = new ModeManager([{ id: "ask", label: "ASK" }])
  if (initialMode !== null) modeManager.setMode(initialMode)
  const stdin = new FakeTTYInput()
  const output = new FakeOutput()
  const compositor = new Compositor({ output: output as any })
  const editor = new EditorController({
    exitFn: () => {},
    prompt: "❯ ",
    continuationPrompt: "  ",
    compositor,
    stdin: stdin as any,
    output: output as any,
    nowFn: () => t,
  })
  const prompts: string[] = []
  const setPrompt = editor.setPrompt.bind(editor)
  editor.setPrompt = (prompt: string, continuation?: string) => {
    prompts.push(plain(prompt))
    setPrompt(prompt, continuation)
  }
  const agent: ReplAgentLike = {
    pluginLoader: () => null,
    modes: () => modeManager,
    async *run() {
      return { blocks: [], text: "", stopReason: "end_turn" } as any
    },
  }
  const done = runRepl(agent, {
    output: output as any,
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
  })
  await Promise.resolve()
  let notified = 0
  modeManager.subscribe(() => notified++)
  return {
    modeManager,
    editor,
    stdin,
    prompts,
    notified: () => notified,
    tick: (ms: number) => {
      t += ms
    },
    quit: async () => {
      stdin.send("\x03")
      stdin.send("\x03")
      await done
    },
  }
}

describe("live-area REPL: Backspace on an empty prompt clears the mode", () => {
  it("clears an active mode and repaints the prompt without the mode label", async () => {
    const s = await setup("ask")
    expect(s.prompts.at(-1)).toContain("ASK")
    s.stdin.send("\x7f")
    expect(s.modeManager.activeId()).toBeNull()
    expect(s.notified()).toBe(1)
    expect(s.prompts.at(-1)).not.toContain("ASK")
    expect(s.prompts.at(-1)).toContain("❯")
    await s.quit()
  })

  it("type in ASK, then delete it at a steady pace: empty + 1 goes to default", async () => {
    const s = await setup("ask")
    s.stdin.send("hello")
    for (let i = 0; i < 5; i++) {
      s.tick(150)
      s.stdin.send("\x7f")
    }
    expect(s.editor.buffer().toString()).toBe("")
    expect(s.modeManager.activeId()).toBe("ask")
    expect(s.notified()).toBe(0)
    s.tick(150)
    s.stdin.send("\x7f")
    expect(s.modeManager.activeId()).toBeNull()
    expect(s.notified()).toBe(1)
    expect(s.prompts.at(-1)).not.toContain("ASK")
    await s.quit()
  })

  it("a held Backspace burst in one chunk also ends in default", async () => {
    const s = await setup("ask")
    s.stdin.send("hi")
    s.stdin.send("\x7f\x7f\x7f\x7f")
    expect(s.modeManager.activeId()).toBeNull()
    expect(s.notified()).toBe(1)
    await s.quit()
  })

  it("keeps the mode when Backspace deletes typed text", async () => {
    const s = await setup("ask")
    s.stdin.send("hi")
    s.stdin.send("\x7f")
    expect(s.modeManager.activeId()).toBe("ask")
    expect(s.notified()).toBe(0)
    await s.quit()
  })

  it("does nothing when no mode is active", async () => {
    const s = await setup(null)
    s.stdin.send("\x7f")
    expect(s.modeManager.activeId()).toBeNull()
    expect(s.notified()).toBe(0)
    await s.quit()
  })
})
