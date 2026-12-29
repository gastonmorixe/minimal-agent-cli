/**
 * One-shot subcommand dispatch for agent startup.
 *
 * The entry point resolves a {@link CommandPlan} from the CLI flags; when the
 * plan selects anything other than the interactive/one-shot agent run
 * (`"run"`), that subcommand is handled here and the process either returns
 * (list/dump commands) or exits (login/logout/auth-status). Lifted out of
 * `src/index.ts` so the entry point stays a thin composition root.
 *
 * Path safety: `repoRoot` is passed IN (computed by the entry point, which
 * lives at `src/` and can trust `import.meta.dirname`). This module never
 * derives filesystem roots from its own location, so it is immune to being
 * moved deeper in the tree — the module-relative-path class of bug.
 *
 * @module host/startup/run-subcommand
 */

import { loadSidebandOnly } from "@minimal-agent/core/host/sideband"
import type { PluginRoots } from "@minimal-agent/core/host-kit/plugin-loader"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import type { CommandPlan } from "../cli/command-plan.ts"
import type { PrintFormat } from "../cli/print-format.ts"
import { builtinArity } from "../cli/registry/arity.ts"
import {
  runAuthStatusCommand,
  runAuthStatusPlanCommand,
  runAuthStatusPruneCommand,
  runAuthStatusRefreshAllCommand,
  runAuthStatusRefreshCommand,
} from "../commands/auth-status.ts"
import { DumpCommandError, runDumpCommand } from "../commands/dump.ts"
import { runListFlagsCommand } from "../commands/list-flags.ts"
import { runListModelsCommand } from "../commands/list-models.ts"
import { runListModelsLiveCommand } from "../commands/list-models-live.ts"
import { runListPluginsCommand } from "../commands/list-plugins.ts"
import { runListProvidersCommand } from "../commands/list-providers.ts"
import { runListSpinnersCommand } from "../commands/list-spinners.ts"
import { runLoginCommand } from "../commands/login.ts"
import { runLogoutCommand } from "../commands/logout.ts"
import { parseSessionsFlags, sessionsErrorLine } from "../commands/sessions.ts"
import { runSessionsEntry } from "../commands/sessions-detail.ts"
import { runUsageCommand } from "../commands/usage.ts"
import { resolveSessionsWidth } from "../ui/chrome/sessions-command.ts"
import { writeCommandRows } from "../ui/command-output.ts"
import { resolveHelpColor } from "../ui/help/policy.ts"
import { c } from "../ui/style/ansi.ts"
import { failureText } from "./core-text.ts"
import { computePluginRoots } from "./plugin-roots.ts"
import { trustedPluginRoots } from "./project-plugin-trust.ts"

/** Everything the subcommand dispatcher needs from the entry point. */
export interface SubcommandContext {
  readonly commandPlan: CommandPlan
  readonly args: string[]
  readonly dumpArg: string | undefined
  readonly dumpFormatArg: string
  readonly dumpPaths: boolean
  readonly sessionsQuery: string | undefined
  readonly usagePeriod: string | undefined
  readonly listModelsProvider: string | undefined
  readonly printFormat: PrintFormat
  /** Repo root (`<repo>`), computed by the caller — never derived here. */
  readonly repoRoot: string
  /** Inline-or-spaced flag reader from the entry point. */
  readonly readFlagValue: (name: string) => string | undefined
}

/** The plugin roots of a command. A command cannot ask, so it skips project plugins with no approval. */
function commandPluginRoots(repoRoot: string): PluginRoots {
  const home = resolveAgentHome()
  const all = computePluginRoots(repoRoot, process.env, process.cwd(), home)
  return trustedPluginRoots(all, process.env, home)
}

/** Dispatch before stdin, auth, plugin sync or provider discovery. */
export async function runEarlyCommand(
  io: import("./update-dispatch.ts").UpdateDispatchIo & { cwd: string },
  repoRoot: string,
): Promise<number | undefined> {
  const { argv, cwd } = io
  if (argv[0] === "update") return (await import("./update-dispatch.ts")).maybeRunUpdate(io)
  if (!argv.includes("inspect")) return undefined
  const { inspectArgs } = await import("./inspect-args.ts")
  const inspect = inspectArgs(argv)
  if (!inspect) return undefined
  if ("error" in inspect) {
    console.error(`error: ${inspect.error}`)
    return 2
  }
  try {
    const { runInspect } = await import("../commands/inspect.ts")
    await runInspect(inspect, cwd, commandPluginRoots(repoRoot))
    return 0
  } catch (err) {
    console.error(`error: ${failureText("could not inspect session", err)}`)
    return 1
  }
}

/**
 * Run the selected one-shot subcommand, if any.
 *
 * @param ctx - The resolved command plan plus the flags each command reads.
 * @returns `true` when a subcommand handled the run (caller should return);
 *   `false` for the `"run"` case (caller proceeds to the agent run). Login,
 *   logout, and auth-status call `process.exit` and never return.
 */
export async function runStartupSubcommand(ctx: SubcommandContext): Promise<boolean> {
  const { commandPlan, args, readFlagValue } = ctx
  switch (commandPlan.command) {
    case "dump": {
      if (!ctx.dumpArg) {
        console.error(`  ${c.boldRed("error")} --dump requires <sid|last>`)
        process.exit(1)
      }
      try {
        await runDumpCommand({
          target: ctx.dumpArg,
          format: ctx.dumpFormatArg,
          paths: ctx.dumpPaths,
          cwd: process.cwd(),
          // The same roots as `list-plugins`: the codec plugin is found there.
          pluginRoots: commandPluginRoots(ctx.repoRoot),
        })
      } catch (err) {
        if (err instanceof DumpCommandError) {
          console.error(`  ${c.boldRed("error")} ${err.message}`)
          process.exit(1)
        }
        console.error(
          `  ${c.boldRed("error")} ${failureText(`could not dump session ${ctx.dumpArg}`, err)}`,
        )
        process.exit(1)
      }
      return true
    }
    case "sessions": {
      // The command returns rows; this host layer writes them (plan item 30).
      const parsed = parseSessionsFlags({
        args,
        query: ctx.sessionsQuery,
        readFlagValue,
        cwd: process.cwd(),
        valueFlags: builtinArity().flagsWithValues,
      })
      const noColor = args.includes("--no-color")
      if (!parsed.ok) {
        // Color only when stderr is a TTY and color is allowed (review m5).
        const errColor = resolveHelpColor(process.env, process.stderr.isTTY, noColor)
        writeCommandRows([sessionsErrorLine(parsed.error, errColor)], process.stderr)
        process.exitCode = 2
        return true
      }
      const out = process.stdout
      // `sessions <sid>` opens the detail view; else the list (item 29).
      // `sessions` has no plugin loader: boot the sideband codec and kinds
      // only, for the lazy summary title (the same roots as `dump`).
      const sideband = await loadSidebandOnly({
        roots: commandPluginRoots(ctx.repoRoot),
      })
      const { rows, exitCode } = runSessionsEntry({
        flags: parsed.flags,
        width: resolveSessionsWidth(out, process.env),
        color: resolveHelpColor(process.env, out.isTTY, noColor),
        sideband,
      })
      writeCommandRows(rows, out)
      if (exitCode !== undefined) process.exitCode = exitCode
      return true
    }
    case "usage":
      await runUsageCommand({ period: ctx.usagePeriod })
      return true
    case "list-flags":
      runListFlagsCommand()
      return true
    case "list-spinners":
      runListSpinnersCommand()
      return true
    case "list-models":
      await runListModelsCommand(ctx.listModelsProvider, { printFormat: ctx.printFormat })
      return true
    case "list-models-live":
      await runListModelsLiveCommand(ctx.listModelsProvider)
      return true
    case "list-providers":
      runListProvidersCommand()
      return true
    case "list-plugins":
      runListPluginsCommand({
        roots: commandPluginRoots(ctx.repoRoot),
        cliArgs: args,
      })
      return true
    case "login": {
      // Provider login flow. Never reads existing credentials — the whole
      // point is to acquire (or replace) them. Email pre-fill via
      // `--email`/`--email-hint`.
      const emailIdx =
        args.indexOf("--email") !== -1 ? args.indexOf("--email") : args.indexOf("--email-hint")
      const loginHint =
        emailIdx !== -1 && args[emailIdx + 1] && !args[emailIdx + 1].startsWith("-")
          ? args[emailIdx + 1]
          : undefined
      const providerIdx = args.indexOf("--provider")
      const providerId =
        providerIdx !== -1 && args[providerIdx + 1] && !args[providerIdx + 1].startsWith("-")
          ? args[providerIdx + 1]
          : undefined
      const authMethod = readFlagValue("--auth-method")
      const nameIdx = args.indexOf("--name")
      const credentialName =
        nameIdx !== -1 && args[nameIdx + 1] && !args[nameIdx + 1].startsWith("-")
          ? args[nameIdx + 1]
          : undefined
      const code = await runLoginCommand({ loginHint, providerId, authMethod, credentialName })
      process.exit(code)
    }
    case "logout": {
      const providerIdx = args.indexOf("--provider")
      const logoutProviderId =
        providerIdx !== -1 && args[providerIdx + 1] && !args[providerIdx + 1].startsWith("-")
          ? args[providerIdx + 1]
          : undefined
      const code = await runLogoutCommand({ providerId: logoutProviderId })
      process.exit(code)
    }
    case "auth-status": {
      const table = args.includes("--table")
      if (args.includes("prune")) {
        const positionals = args.filter(
          (a) => !a.startsWith("-") && a !== "auth-status" && a !== "prune",
        )
        if (positionals.length > 0) {
          console.error(
            `  ${c.boldRed("error")} auth-status prune takes no credential argument (got "${positionals[0]}")`,
          )
          process.exit(1)
        }
        const parallelRaw = readFlagValue("--parallel")
        const parsed = parallelRaw ? Number.parseInt(parallelRaw, 10) : 4
        const code = await runAuthStatusPruneCommand({
          dryRun: args.includes("--dry-run") ? true : undefined,
          force: args.includes("--force") ? true : undefined,
          table: table ? true : undefined,
          parallel: Number.isFinite(parsed) ? parsed : 4,
        })
        process.exit(code)
      }
      if (args.includes("plan")) {
        const positionals = args.filter(
          (a) => !a.startsWith("-") && a !== "auth-status" && a !== "plan",
        )
        const parallelRaw = readFlagValue("--parallel")
        const parsed = parallelRaw ? Number.parseInt(parallelRaw, 10) : 4
        const credential = positionals[0] ?? readFlagValue("--name")
        const code = await runAuthStatusPlanCommand({
          ...(credential ? { credential } : {}),
          table: table ? true : undefined,
          all: args.includes("--all") ? true : undefined,
          parallel: Number.isFinite(parsed) ? parsed : 4,
        })
        process.exit(code)
      }
      if (args.includes("refresh-all")) {
        const parallelRaw = readFlagValue("--parallel")
        const parsed = parallelRaw ? Number.parseInt(parallelRaw, 10) : 4
        const code = await runAuthStatusRefreshAllCommand({
          parallel: Number.isFinite(parsed) ? parsed : 4,
        })
        process.exit(code)
      }
      if (args.includes("refresh")) {
        const nameValue = readFlagValue("--name")
        const providerFlag = readFlagValue("--provider")
        const positionals = args.filter(
          (a) => !a.startsWith("-") && a !== "auth-status" && a !== "refresh",
        )
        const positional = positionals[0]
        const credential = positional ?? nameValue ?? providerFlag
        if (!credential) {
          console.error(`  ${c.boldRed("error")} auth-status refresh requires <credential>`)
          process.exit(1)
        }
        const code = await runAuthStatusRefreshCommand({
          credential,
          ...(providerFlag && positional && providerFlag !== positional
            ? { providerId: providerFlag }
            : {}),
          ...(!positional && providerFlag && nameValue ? { providerId: providerFlag } : {}),
        })
        process.exit(code)
      }
      const code = await runAuthStatusCommand({ table })
      process.exit(code)
    }
    case "run":
      return false
  }
  return false
}
