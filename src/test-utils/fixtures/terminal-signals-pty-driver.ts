/**
 * Driver for `e2e/terminal-signals-pty.e2e.test.ts`. It runs in a private PTY,
 * with the real plugin loader, plugin UI loader, `runLiveAreaRepl` and REPL.
 * Only the agent is a fake: it prints the prompt that it got.
 *
 * Env: `TS_PLUGINS` is the plugin root. A folder that does not exist gives no
 * plugin. `TS_MODE`:
 * - `run`: a normal session;
 * - `throw`: the REPL throws after the editor started;
 * - `sigterm`: the process gets a real SIGTERM in the write call of the first
 *   title byte. With no signal handler at that moment, the process dies there;
 * - `hangup`: a progress bar repeats, the real session store and its fatal
 *   handlers are on, and an exit guard needs 500 ms. The guard writes `saved`
 *   to the file `TS_MARK`, because the terminal can be closed.
 */
import { appendFileSync } from "node:fs"

import { EventBus } from "@minimal-agent/core/host/event-bus"
import { getSessionId } from "@minimal-agent/core/host/session-id"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"

import { registerExitGuard } from "../../editor/signal-exit.ts"
import { loadPluginUi } from "../../plugins-ui/ui-loader.ts"
import { type ReplAgentLike, runRepl } from "../../repl.ts"
import { runLiveAreaRepl } from "../../startup/live-repl.ts"
import { bootSessionStores } from "../../startup/session-store-boot.ts"
import { cliTerminalSignals } from "../../ui/terminal/terminal-signals.ts"

const root = process.env.TS_PLUGINS ?? ""
const mode = process.env.TS_MODE ?? "run"
const none = `${root}-none`

const loader = await PluginLoader.load({
  bus: new EventBus(),
  sessionId: getSessionId(),
  roots: { embedded: [root], user: [none], project: [none] },
  logger: (m) => process.stdout.write(`LOADER ${m}\n`),
})
await loadPluginUi({
  packages: loader.loadedPackages(),
  logger: (m) => process.stdout.write(`UI ${m}\n`),
})

const agent: ReplAgentLike = {
  pluginLoader: () => loader,
  async *run(text) {
    yield `GOT${JSON.stringify(text)}`
    return { blocks: [], text: "", stopReason: "end_turn" } as never
  },
}

if (mode === "sigterm") {
  const write = process.stdout.write.bind(process.stdout)
  let sent = false
  process.stdout.write = ((chunk: string) => {
    const result = write(chunk)
    if (!sent && chunk.includes("\x1b]2;")) {
      sent = true
      process.kill(process.pid, "SIGTERM")
    }
    return result
  }) as typeof process.stdout.write
}

if (mode === "hangup") {
  await bootSessionStores({
    sid: getSessionId(),
    resumeSid: null,
    selectedModel: "test-model",
    providerId: "test",
    systemHash: "h",
    toolsHash: "h",
    output: process.stdout,
  })
  const bar = cliTerminalSignals()
    .forPlugin("bar", ["ui:osc:9"], () => {})
    .claim(9)
  setInterval(() => bar?.write("4;3;0"), 20)
  registerExitGuard(async () => {
    await Bun.sleep(500)
    appendFileSync(process.env.TS_MARK ?? "", "saved")
  })
}

const throwingRepl: typeof runRepl = async (_agent, opts) => {
  const editor = opts?.editor as { start(): void; stop(): void }
  editor.start()
  editor.stop()
  throw new Error("REPL-FAILED")
}

try {
  await runLiveAreaRepl({
    agent,
    repl: mode === "throw" ? throwingRepl : runRepl,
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
  })
} catch (e) {
  process.stdout.write(`CAUGHT ${(e as Error).message}\n`)
  process.exit(3)
}
process.exit(0)
