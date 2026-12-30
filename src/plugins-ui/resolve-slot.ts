/**
 * Resolve a validated live-area slot to invocable form (S35). Moved from
 * core with the `ui` block.
 *
 * Files are reached through core's `PluginPackage` for the package dir
 * (`pluginPackageFor`): a disk package behaves as before (`existsSync`,
 * an `import()` of the absolute path through {@link importPluginModule}),
 * and an embedded package of a compiled binary uses its table (module
 * thunks, and an extracted copy for a subprocess command).
 *
 * @module plugins-ui/resolve-slot
 */

import { type PluginPackage, pluginPackageFor } from "@minimal-agent/core/host-kit/embedded-plugins"
import type {
  LiveAreaHandler,
  LiveAreaHandlerContext,
  ManifestLiveAreaSlot,
  ResolvedLiveAreaSlot,
} from "@minimal-agent/core/plugin-api/types/plugin"
import {
  childEnv,
  PLUGIN_DIR_ENV,
  PROJECT_CWD_ENV,
  pluginExecArgv,
  pluginNeutralCwd,
} from "@minimal-agent/core/plugin-api/utils/self-spawn"

import { importPluginModule } from "./plugin-module.ts"

/**
 * Import the module `rel` of `pkg`. A disk package keeps the containment
 * and core-path checks of {@link importPluginModule}. An embedded package
 * imports its table thunk (the table only holds the package's own files).
 */
export function importPackageModule(pkg: PluginPackage, rel: string): Promise<unknown> {
  if (pkg.kind === "embedded") return pkg.importModule(rel)
  return importPluginModule(pkg.resolve(rel), pkg.dir)
}

/**
 * Pids of slot subprocesses in flight. Bun kills no child on exit, so ONE
 * lazy `process.on("exit")` listener SIGKILLs them. The slot is not
 * detached: it stays in the CLI process group, so a terminal close still
 * sends it SIGHUP and `/dev/tty` still works. The core child registry is
 * not exported to hosts, so the CLI keeps this small set itself.
 */
const liveSlotPids = new Set<number>()
let slotExitListener = false

/** Track `pid` until it exits, and install the exit listener once. */
function trackSlotPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return
  liveSlotPids.add(pid)
  if (slotExitListener) return
  slotExitListener = true
  process.on("exit", () => {
    for (const p of liveSlotPids) {
      try {
        process.kill(p, "SIGKILL")
      } catch {
        // already gone
      }
    }
    liveSlotPids.clear()
  })
}

/** SIGKILL a slot subprocess by pid. Never throws. */
function killSlot(proc: { kill(sig?: number | string): void }): void {
  try {
    proc.kill("SIGKILL")
  } catch {
    // already gone
  }
}

/** CLI-only opt-in. The scheduler validates the returned parts. */
export type FooterSlot = ResolvedLiveAreaSlot & {
  readonly invokeFooterParts?: (ctx: LiveAreaHandlerContext) => Promise<unknown>
}

type SlotModule = {
  default?: LiveAreaHandler
  footerPartsV1?: FooterSlot["invokeFooterParts"]
}

/**
 * Resolve a single {@link ManifestLiveAreaSlot} to invocable form.
 *
 * Module handlers must `export default` a {@link LiveAreaHandler}. The
 * loader applies normalized defaults (position=`"footer"`,
 * refreshMs=60_000, timeoutMs=5000) before invocation so the scheduler
 * never has to second-guess them.
 *
 * Returns `null` (with a logged diagnostic) on missing module / bad
 * default export / missing executable. The plugin's tools and other
 * subscriptions are NOT affected — broken slot ≠ broken plugin.
 */
export async function resolveLiveAreaSlot(
  slot: ManifestLiveAreaSlot,
  pluginId: string,
  packageDir: string,
  logger: (msg: string) => void,
): Promise<FooterSlot | null> {
  const definition: ManifestLiveAreaSlot = {
    ...slot,
    position: slot.position ?? "footer",
    refreshMs: slot.refreshMs ?? 60_000,
    timeoutMs: slot.timeoutMs ?? 5000,
    // Pass through verbatim — empty string is a deliberate opt-out;
    // undefined means "no row reserved before first invoke".
    placeholder: slot.placeholder,
    // Normalize undefined/null → empty array so the scheduler can iterate
    // without a null check.
    refreshOn: slot.refreshOn ?? [],
  }

  const pkg = pluginPackageFor(packageDir)
  if (slot.handler.type === "module") {
    const abs = pkg.resolve(slot.handler.path)
    if (!pkg.hasFile(slot.handler.path)) {
      logger(`${packageDir}: live-area slot handler module not found: ${abs}`)
      return null
    }
    let mod: SlotModule
    try {
      mod = (await importPackageModule(pkg, slot.handler.path)) as SlotModule
    } catch (e) {
      logger(
        `${packageDir}: failed to import live-area slot handler ${abs}: ${
          e instanceof Error ? e.message : String(e)
        }`,
      )
      return null
    }
    const fn = mod.default
    if (typeof fn !== "function") {
      logger(`${packageDir}: live-area slot handler ${abs} has no default export function`)
      return null
    }
    const parts = definition.position === "footer" ? mod.footerPartsV1 : undefined
    return {
      definition,
      pluginId,
      packageDir,
      entryAbsolute: abs,
      ...(typeof parts === "function"
        ? { invokeFooterParts: async (ctx: LiveAreaHandlerContext) => parts(ctx) }
        : {}),
      invoke: async (ctx: LiveAreaHandlerContext) => {
        const out = await fn(ctx)
        if (out == null) return null
        if (typeof out !== "string") {
          throw new Error(
            `live-area slot "${slot.id}" returned non-string (${typeof out}). Expected string | null`,
          )
        }
        return out
      },
    }
  }

  // subprocess
  const cmd = slot.handler.command
  const exe = cmd[0]
  if (!pkg.hasFile(exe)) {
    logger(`${packageDir}: live-area slot executable not found: ${pkg.resolve(exe)}`)
    return null
  }
  // Disk: the path itself. Embedded: extracted once into the package dir.
  let exeAbs: string
  try {
    exeAbs = pkg.execPath(exe)
  } catch (e) {
    logger(
      `${packageDir}: live-area slot executable not usable: ${e instanceof Error ? e.message : String(e)}`,
    )
    return null
  }
  return {
    definition,
    pluginId,
    packageDir,
    entryAbsolute: exeAbs,
    invoke: async (ctx: LiveAreaHandlerContext) => {
      // Not detached: the slot stays in the CLI process group (terminal
      // SIGHUP, `/dev/tty`). The timeout and `ctx.abort` kill it by pid, and
      // the exit listener kills it if the CLI exits first.
      // A neutral folder: no tsconfig.json, jsconfig.json, bunfig.toml or
      // .env of the project. The project folder is MINIMAL_AGENT_CWD and the
      // package dir TUI_PLUGIN_DIR. A Bun shebang gets the isolation flags.
      const proc = Bun.spawn(pluginExecArgv(exeAbs, cmd.slice(1)), {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
        cwd: pluginNeutralCwd(),
        env: childEnv({
          ...ctx.env,
          [PROJECT_CWD_ENV]: ctx.cwd,
          [PLUGIN_DIR_ENV]: ctx.packageDir,
        }),
      })
      const pid = proc.pid
      trackSlotPid(pid)
      void proc.exited.then(() => liveSlotPids.delete(pid))
      const kill = () => killSlot(proc)
      const timer = setTimeout(kill, definition.timeoutMs ?? 5000)
      const abort = ctx.abort
      if (abort?.aborted) kill()
      else abort?.addEventListener("abort", kill, { once: true })
      try {
        const envelope = JSON.stringify({ tick: ctx.tick, cwd: ctx.cwd, env: ctx.env })
        void proc.stdin.write(envelope + "\n")
        void proc.stdin.end()
        const out = await new Response(proc.stdout).text()
        await proc.exited
        const trimmed = out.replace(/\n+$/, "")
        return trimmed.length === 0 ? null : trimmed
      } finally {
        clearTimeout(timer)
        abort?.removeEventListener("abort", kill)
      }
    },
  }
}
