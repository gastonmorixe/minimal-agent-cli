/**
 * A prompt that overflows the context each time gets one recovery from the
 * live REPL, not an endless row of them. The second overflow with no progress
 * shows the ways out and puts the prompt back into the editor. Progress or a
 * new prompt can recover again.
 *
 * @module repl-live-area.recovery-loop.test
 */

import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { type QueueItem, queueFilePath } from "@minimal-agent/core/host/queue-store"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { EditorController } from "./editor-controller.ts"
import { type ReplAgentLike, runRepl } from "./repl.ts"
import { Compositor } from "./ui/compositor.ts"

class FakeTTYInput extends EventEmitter {
  isTTY = true
  setEncoding = () => this
  resume = () => this
  pause = () => this
  setRawMode = () => this
}

mkdirSync(join(process.cwd(), "tmp"), { recursive: true })
const sessionsDir = mkdtempSync(join(process.cwd(), "tmp", "recovery-loop-"))
afterAll(() => rmSync(sessionsDir, { recursive: true, force: true }))

const prevEnv = process.env.MINIMAL_AGENT_AUTO_COMPACT
beforeEach(() => {
  delete process.env.MINIMAL_AGENT_AUTO_COMPACT
})
afterEach(() => {
  if (prevEnv === undefined) delete process.env.MINIMAL_AGENT_AUTO_COMPACT
  else process.env.MINIMAL_AGENT_AUTO_COMPACT = prevEnv
})

/** Type each line of `lines` into a live REPL whose agent overflows while `overflows()` is true. */
async function drive(
  lines: string[],
  overflows: (run: number) => boolean,
  opts: {
    progress?: "turn_completed" | "tool_result"
    gapMs?: number
    slowMs?: number
    /** The rows of the queue file at the start. */
    saved?: QueueItem[]
  } = {},
) {
  const sessionId = `ma-loop-${randomUUID()}`
  if (opts.saved) await Bun.write(queueFilePath(sessionId, sessionsDir), JSON.stringify(opts.saved))
  const runs: string[] = []
  const count = { compacts: 0, rollbacks: 0 }
  let screen = ""
  let last = ""
  const agent = {
    pluginLoader: () => null,
    async *run(text: string, runOpts?: { onEvent?: (event: unknown) => unknown }) {
      runs.push(text)
      last = text
      if (opts.slowMs) await Bun.sleep(opts.slowMs)
      if (opts.progress) await runOpts?.onEvent?.({ type: opts.progress })
      // A safety stop: with no guard, the loop would not end.
      if (runs.length <= 40 && overflows(runs.length)) {
        throw new Error("context_length_exceeded: too long")
      }
      yield "fine\n"
      return { blocks: [], text: "fine\n", stopReason: "end_turn" }
    },
    history: () => [{ role: "user", content: last }],
    rollbackPendingTurn: () => {
      count.rollbacks += 1
      return true
    },
    compact: async () => {
      count.compacts += 1
      return { reason: "exceeded", kind: "local", messagesBefore: 9, messagesAfter: 7 }
    },
  } as unknown as ReplAgentLike
  const stdin = new FakeTTYInput()
  const output = {
    isTTY: true,
    columns: 400,
    rows: 24,
    write: (chunk: string | Uint8Array) => {
      screen += String(chunk)
      return true
    },
  }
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
    statusBus: new StatusBus(),
    statusRenderer: null,
    useLiveArea: true,
    compositor,
    editor,
    sessionId,
    sessionsDir,
  })
  await Bun.sleep(20)
  for (const line of lines) {
    stdin.emit("data", line)
    stdin.emit("data", "\r")
    await Bun.sleep(opts.gapMs ?? 400)
  }
  await Bun.sleep(400)
  const left = editor.buffer().toString()
  stdin.emit("data", "\x03")
  stdin.emit("data", "\x03")
  stdin.emit("data", "\x03")
  await repl
  return { runs, ...count, screen, left }
}

describe("live REPL: context overflow recovery", () => {
  it("a prompt that always overflows: one recovery, then the ways out, and no more requests", async () => {
    const r = await drive(["too big"], () => true)
    expect(r.runs).toEqual(["too big", "too big"])
    expect(r.compacts).toBe(1)
    expect(r.rollbacks).toBe(1)
    expect(r.screen).toContain("context_length_exceeded")
    expect(r.screen).toContain("/compact tail tail=0")
    // The prompt is not lost.
    expect(r.left).toBe("too big")
  }, 30_000)

  for (const progress of ["turn_completed", "tool_result"] as const) {
    it(`a run with 12 overflows and progress (${progress}) between them continues`, async () => {
      const r = await drive(["long run"], (run) => run <= 12, { progress })
      expect(r.runs).toHaveLength(13)
      expect(r.compacts).toBe(12)
      expect(r.rollbacks).toBe(0)
      expect(r.left).toBe("")
      expect(r.screen).toContain("fine")
    }, 30_000)
  }

  it("typed prompts that wait in the queue are not sent into the full context", async () => {
    const lines = ["first", "second", "third"]
    const r = await drive(lines, () => true, { gapMs: 5, slowMs: 60 })
    expect(r.runs).toEqual(["first", "first"])
    expect(r.compacts).toBe(1)
    for (const line of lines) expect(r.left).toContain(line)
  }, 30_000)

  it("a saved retry runs once without another compact and returns only the typed draft", async () => {
    const saved: QueueItem[] = [
      { text: "expanded", commitLines: [], source: "recovery", retryDraft: "too big" },
      { text: "report", commitLines: [], source: "inject" },
    ]
    const r = await drive([], (run) => run === 1, { saved })
    expect(r.runs).toEqual(["expanded", "report"])
    expect(r.compacts).toBe(0)
    expect(r.rollbacks).toBe(1)
    expect(r.left).toBe("too big")
  }, 30_000)

  it("a new prompt after that can recover again", async () => {
    // Runs 1 and 2 are the first prompt. Run 3 overflows one time.
    // Ctrl+C clears the restored prompt. Then the user types a new one.
    const r = await drive(["too big", "\x15smaller"], (run) => run <= 3)
    expect(r.runs).toEqual(["too big", "too big", "smaller", "smaller"])
    expect(r.compacts).toBe(2)
    expect(r.rollbacks).toBe(1)
    expect(r.screen).toContain("fine")
  }, 30_000)
})
