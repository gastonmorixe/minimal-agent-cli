/**
 * The exit hint about the proxy flags (F8), from the options of the live-area
 * REPL to the goodbye banner on stderr.
 *
 * @module startup/live-repl.proxy-hint.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

import { EventBus } from "@minimal-agent/core/host/event-bus"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

import { EditorController } from "../editor-controller.ts"
import { type ReplAgentLike, runRepl } from "../repl.ts"
import { Compositor } from "../ui/compositor.ts"
import { runLiveAreaRepl } from "./live-repl.ts"

const TMP_ROOT = join(import.meta.dir, "..", "..", "tmp")
const SID = "5d6e7f80-1a2b-4c3d-8e4f-5a6b7c8d9e0f"
// No terminal probe in the test.
const ENV = { MINIMAL_AGENT_NO_SYNC: "1", MINIMAL_AGENT_NERD_GLYPH_CELLS: "1" }

let dir = ""
let saved: Array<readonly [string, string | undefined]> = []

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = mkdtempSync(join(TMP_ROOT, "proxy-hint-"))
  saved = Object.keys(ENV).map((k) => [k, process.env[k]] as const)
  Object.assign(process.env, ENV)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function emptyLoader(): Promise<PluginLoader> {
  return PluginLoader.load({
    bus: new EventBus(),
    sessionId: SID,
    embeddedDir: join(dir, "none"),
    roots: { project: [join(dir, "none", "plugins")] },
    logger: () => {},
  })
}

class FakeStdin extends EventEmitter {
  isTTY = true
  setEncoding = () => this
  resume = () => this
  pause = () => this
  setRawMode = () => this
}

describe("proxy hint at exit", () => {
  it("runLiveAreaRepl gives proxyFlagForm to the REPL", async () => {
    const loader = await emptyLoader()
    let got: unknown = "not called"
    await runLiveAreaRepl({
      agent: { pluginLoader: () => loader } as never,
      repl: async (_agent, opts) => {
        got = opts?.proxyFlagForm
      },
      formatterCmd: undefined,
      auth: { type: "api-key", token: "t" },
      spinner: undefined,
      args: [],
      userConfig: {},
      modeManager: null,
      hasPlugins: false,
      loader,
      liveAreaSlots: [],
      pendingDraft: null,
      scrollbackSink: null,
      proxyFlagForm: "native",
    })
    expect(got).toBe("native")
  })

  it("the REPL prints the hint after a confirmed quit", async () => {
    const loader = await emptyLoader()
    const agent: ReplAgentLike = {
      pluginLoader: () => loader,
      // biome-ignore lint/correctness/useYield: no turn runs in this test.
      async *run() {
        return { blocks: [], text: "", stopReason: "end_turn" } as never
      },
    }
    const stdin = new FakeStdin()
    const output = { isTTY: true, columns: 80, rows: 24, write: () => true }
    const compositor = new Compositor({ output: output as never })
    const editor = new EditorController({
      exitFn: () => {},
      prompt: "> ",
      continuationPrompt: "  ",
      compositor,
      stdin: stdin as never,
      output: output as never,
    })
    let err = ""
    const write = process.stderr.write
    process.stderr.write = ((chunk: string | Uint8Array) => {
      err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()
      return true
    }) as typeof process.stderr.write
    try {
      const repl = runRepl(agent, {
        output: output as never,
        statusBus: new StatusBus(),
        statusRenderer: null,
        useLiveArea: true,
        compositor,
        editor,
        sessionId: SID,
        sessionsDir: dir,
        proxyFlagForm: "native",
      })
      await new Promise((r) => setTimeout(r, 20))
      stdin.emit("data", "\x03")
      stdin.emit("data", "\x03")
      await repl
    } finally {
      process.stderr.write = write
    }
    expect(err).toContain(`--resume ${SID}`)
    expect(err).toContain("not saved: add --provider and the --proxy-speedup-* flags again")
  })
})
