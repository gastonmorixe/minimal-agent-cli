/**
 * The connection of the terminal signals and the work feed in
 * `runLiveAreaRepl`: the order at start and at exit, and no change when no
 * plugin asks. The PTY runs are in `e2e/terminal-signals-pty.e2e.test.ts`.
 *
 * @module startup/live-repl.terminal.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { join } from "node:path"

import { EventBus } from "@minimal-agent/core/host/event-bus"
import { getSessionId } from "@minimal-agent/core/host/session-id"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { WorkDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"

import { EditorController } from "../editor-controller.ts"
import type { runRepl } from "../repl.ts"
import {
  createTerminalSignalHost,
  type TerminalSignalHost,
} from "../ui/terminal/terminal-signals.ts"
import { runLiveAreaRepl } from "./live-repl.ts"

const ENV: Record<string, string | undefined> = {
  // No older terminal probe in the test.
  MINIMAL_AGENT_NO_SYNC: "1",
  MINIMAL_AGENT_NERD_GLYPH_CELLS: "1",
  TERM: "xterm-256color",
  TMUX: undefined,
  STY: undefined,
}
const undo: Array<() => void> = []

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function setTTY(stream: object, value: boolean): void {
  const old = Object.getOwnPropertyDescriptor(stream, "isTTY")
  Object.defineProperty(stream, "isTTY", { value, configurable: true, writable: true })
  undo.push(() => {
    if (old) Object.defineProperty(stream, "isTTY", old)
    else Reflect.deleteProperty(stream, "isTTY")
  })
}

let log: string[] = []
/** What went to the real stdout write function. */
let written = ""

beforeEach(() => {
  log = []
  written = ""
  for (const [key, value] of Object.entries(ENV)) {
    const old = process.env[key]
    undo.push(() => setEnv(key, old))
    setEnv(key, value)
  }
  // The real start needs a terminal on stdin.
  const start = spyOn(EditorController.prototype, "start").mockImplementation(() => {
    log.push("editor.start")
  })
  undo.push(() => start.mockRestore())
  const write = process.stdout.write
  undo.push(() => {
    process.stdout.write = write
  })
  process.stdout.write = ((chunk: string) => {
    written += chunk
    return true
  }) as typeof process.stdout.write
})

afterEach(() => {
  for (const fn of undo.splice(0).toReversed()) fn()
})

/** A host that records its calls. */
function fakeHost(wantsProbe: boolean): TerminalSignalHost {
  return {
    forPlugin: () => {
      throw new Error("not used")
    },
    wantsProbe: () => {
      log.push("wantsProbe")
      return wantsProbe
    },
    attach: ({ write }) => {
      log.push("attach")
      write("RAW")
    },
    onReply: (reply) => log.push(`reply:${reply.kind}`),
    releasePlugin: () => {},
    detach: (opts) => {
      log.push(opts?.crash ? "detach:crash" : "detach")
    },
  }
}

type FakeRepl = (editor: EditorController) => Promise<void> | void

async function run(
  terminal: TerminalSignalHost,
  repl: FakeRepl,
  core: object | null = null,
): Promise<void> {
  const none = join(import.meta.dir, "no-such-dir")
  const loader = await PluginLoader.load({
    bus: new EventBus(),
    sessionId: getSessionId(),
    embeddedDir: none,
    roots: { project: [join(none, "plugins")] },
    logger: () => {},
  })
  const hooks = loader.hooks()
  const emitAsync = hooks.emitAsync.bind(hooks)
  const unpatched = process.stdout.write
  hooks.emitAsync = (channel, payload) => {
    if (channel === "work.didChange") {
      const { state, sid } = payload as WorkDidChangePayload
      expect(sid).toBe(getSessionId())
      const installed = process.stdout.write !== unpatched
      log.push(`${state}${installed ? "" : ":uninstalled"}`)
    }
    emitAsync(channel, payload)
  }
  await runLiveAreaRepl({
    agent: { pluginLoader: () => loader, ...(core && { agentCore: () => core }) } as never,
    repl: (async (_agent, opts) => {
      log.push("repl")
      await repl(opts?.editor as unknown as EditorController)
    }) as typeof runRepl,
    formatterCmd: undefined,
    auth: { type: "api-key", token: "t" },
    spinner: undefined,
    args: [],
    userConfig: {},
    modeManager: null,
    hasPlugins: true,
    loader,
    liveAreaSlots: [],
    pendingDraft: null,
    scrollbackSink: null,
    proxyFlagForm: undefined,
    terminal,
  })
}

const stdinOf = (editor: EditorController) => (editor as unknown as { stdin: unknown }).stdin

describe("terminal signals in runLiveAreaRepl", () => {
  it("the order at start and at exit, with open work", async () => {
    await run(fakeHost(true), (editor) => {
      editor.start()
      editor.notifyTurnStart()
    })
    expect(log).toEqual([
      "wantsProbe",
      "repl",
      "editor.start",
      "attach",
      "active",
      "detach",
      // The feed closes the open work before the interceptor goes away.
      "idle",
    ])
  })

  it("the idle waits for a compact that the core of the agent holds", async () => {
    const compact = Promise.withResolvers<void>()
    const core = { compacting: true, whenCompactIdle: () => compact.promise }
    const work = () => log.filter((entry) => entry === "active" || entry === "idle")
    await run(
      fakeHost(false),
      async (editor) => {
        editor.notifyTurnStart()
        editor.notifyTurnEnd()
        await Bun.sleep(5)
        expect(work()).toEqual(["active"])
        core.compacting = false
        compact.resolve()
        await Bun.sleep(5)
        expect(work()).toEqual(["active", "idle"])
      },
      core,
    )
    expect(work()).toEqual(["active", "idle"])
  })

  it("the signals use the raw stdout function, not the compositor", async () => {
    await run(fakeHost(false), (editor) => {
      editor.start()
      expect(written).toBe("RAW")
    })
  })

  it("a second editor.start does not attach again", async () => {
    await run(fakeHost(false), (editor) => {
      editor.start()
      editor.start()
    })
    expect(log.filter((entry) => entry === "attach")).toHaveLength(1)
  })

  it("the REPL throws: a crash cleanup comes first, and the error stays", async () => {
    const error = new Error("boom")
    const result = run(fakeHost(false), (editor) => {
      editor.start()
      editor.notifyTurnStart()
      throw error
    })
    expect(await result.catch((e: unknown) => e)).toBe(error)
    expect(log.slice(-4)).toEqual(["active", "detach:crash", "detach", "idle"])
  })

  it("a probe: the editor gets the filter, and the replies go to the host", async () => {
    await run(fakeHost(true), (editor) => {
      const stdin = stdinOf(editor) as NodeJS.ReadStream
      expect(stdin).not.toBe(process.stdin)
      let text = ""
      const onData = (chunk: string) => {
        text += chunk
      }
      stdin.on("data", onData)
      process.stdin.emit("data", "a\x1b]7501;?\x1b\\\x1b[?62c")
      stdin.off("data", onData)
      process.stdin.pause()
      expect(text).toBe("a")
    })
    expect(log).toContain("reply:status")
    expect(log).toContain("reply:fence")
  })

  it("no plugin asks: the same stdin object and no byte", async () => {
    setTTY(process.stdin, true)
    setTTY(process.stdout, true)
    await run(createTerminalSignalHost(), (editor) => {
      editor.start()
      expect(stdinOf(editor)).toBe(process.stdin)
    })
    expect(written).toBe("")
  })

  for (const [stdin, stdout] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ] as const) {
    const both = stdin && stdout
    it(`stdin ${stdin}, stdout ${stdout} as a terminal: ${both ? "" : "no "}output`, async () => {
      setTTY(process.stdin, stdin)
      setTTY(process.stdout, stdout)
      const host = createTerminalSignalHost()
      const signals = host.forPlugin("p", ["ui:osc:2"], () => {})
      signals.claim(2)?.write("title")
      signals.onProbe(() => {})
      await run(host, (editor) => {
        editor.start()
        expect(stdinOf(editor) === process.stdin).toBe(!both)
      })
      expect(written !== "").toBe(both)
    })
  }
})
