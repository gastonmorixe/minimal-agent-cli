/**
 * Entrypoint argument preparation.
 *
 * This module owns the side-effecting CLI startup bits that sit above the
 * pure `src/cli/*` parsers: smart-dash rejection, help dispatch, env flag
 * propagation, config loading, command planning, startup-tree visibility, and
 * early session-id seeding. `src/index.ts` calls it once and stays as the
 * composition root for startup ordering.
 *
 * @module host/startup/entry-args
 */

import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { loadPluginEnabledOverrides } from "@minimal-agent/core/host/config"
import { collectFlagValues } from "@minimal-agent/core/host/plugin-enable-resolution"
import { resolveEffectivePlatform } from "@minimal-agent/core/host/plugin-platform-resolution"
import { setSessionId } from "@minimal-agent/core/host/session-id"
import { matchSessionTarget } from "@minimal-agent/core/host/session-index"
import { SystemPromptOverrideError } from "@minimal-agent/core/host/system-prompt-overrides"
import type { CatalogCliEntry } from "@minimal-agent/core/plugin-api/types/cli-contract"
import { resolveAgentHome } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import { findDashTypos, formatDashTypoError, normalizeArgs } from "../cli/cli-args.ts"
import { type CommandPlan, planCommand } from "../cli/command-plan.ts"
import { extractPromptFromArgs } from "../cli/extract-prompt.ts"
import { CliFlagError, type CliOptions, parseCliOptions } from "../cli/parse-argv.ts"
import { builtinRegistry } from "../cli/registry/index.ts"
import { findHostMode, readHelpCatalog, usableHostModeIds } from "../cli/registry/plugins.ts"
import { type HelpRequest, resolveHelpRequest } from "../cli/registry/resolve.ts"
import { suggest } from "../cli/registry/suggest.ts"
import { resolveSystemPromptOverridesForStartup } from "../cli/system-prompt-override-resolution.ts"
import { commandFlags, findUnknownFlag, formatUnknownFlag } from "../cli/unknown-flags.ts"
import { sessionTargetFailureText } from "../commands/session-prefix-text.ts"
import { isVersionRequest, renderVersion } from "../commands/version.ts"
import { resolveCliMaxConcurrentToolCalls } from "../config/concurrency-cap.ts"
import { type CliUserConfig, loadCliUserConfig } from "../config/terminal-config.ts"
import { parseFormatterCommand } from "../ui/formatter/formatter.ts"
import { wantsJsonHelp } from "../ui/help/json.ts"
import { setStartupTreeVisible } from "../ui/startup/tree.ts"
import { dryRunEnableIds } from "./dry-run.ts"
import {
  type HelpOutput,
  printHelp,
  printHelpError,
  printHelpJson,
  printHostModeHelp,
  renderHostModeHelpJson,
} from "./help.ts"
import { computePluginRoots } from "./plugin-roots.ts"
import { checkProjectPlugins, trustProjectOf } from "./project-plugin-trust.ts"
import { loadStartupProfileArg } from "./startup-profile-boot.ts"

/** Process environment shape used by startup argument preparation. */
export type EntrypointEnv = Record<string, string | undefined>

/** Writable stream slice used for early CLI errors. */
export type EntrypointStderr = Pick<NodeJS.WriteStream, "write">

/** Input accepted by the stdin prompt reader. */
export type PromptInput = AsyncIterable<Buffer | Uint8Array | string>

/** Dependencies for {@link prepareEntrypointArgs}. */
export interface PrepareEntrypointArgsInput {
  /** Raw argv, without the executable and script slots. */
  readonly rawArgv: string[]
  /** Mutable process environment. Debug/verbose flags are propagated here. */
  readonly env: EntrypointEnv
  /** Current working directory, used for `--resume-same-sid last` resolution. */
  readonly cwd: string
  /** Error sink for early failures. Defaults to `process.stderr`. */
  readonly stderr?: EntrypointStderr
  /** Exit hook for tests. Defaults to `process.exit`. */
  readonly exit?: (code: number) => never
  /**
   * Help output override for tests. It gets the resolved request (help or
   * unknown) and replaces both the help text and the help error. The exit
   * code stays 0 for help and 2 for unknown. Defaults to the real output.
   */
  readonly printHelp?: (req: HelpRequest) => void
  /** Help sink. Defaults to `process.stdout`. */
  readonly stdout?: HelpOutput
  /**
   * The plugin catalog for help (M-10). Called only in help mode, at most
   * once. Defaults to {@link defaultHelpCatalog}: the real plugin roots,
   * config, env, and CLI overrides. Tests pass a fixture catalog here, so
   * help output does not depend on the plugins of the machine.
   */
  readonly helpCatalog?: () => readonly CatalogCliEntry[]
}

/**
 * The plugin catalog for help, read the way the loader reads plugins
 * (src/main.ts): the roots of `computePluginRoots` (the CLI dir, `env`,
 * `cwd`, the agent home), the config overrides, the env and CLI override
 * lists (with the `--no-agents-md` and `--dry-run` aliases), and the effective platform. JSON
 * only, no plugin module import (R-18, R-22).
 */
export function defaultHelpCatalog(
  rawArgv: readonly string[],
  env: EntrypointEnv,
  cwd: string,
): CatalogCliEntry[] {
  const here = import.meta.dirname ?? dirname(fileURLToPath(import.meta.url))
  const cliRoot = dirname(dirname(here))
  const noAgentsMd =
    rawArgv.includes("--no-agents-md") ||
    rawArgv.includes("--no-agents") ||
    env.MINIMAL_AGENT_NO_AGENTS_MD === "1"
  const platformIdx = rawArgv.indexOf("--platform")
  const agentHome = resolveAgentHome(env)
  const catalogEnv = { ...env }
  if (rawArgv.includes("--trust-project-plugins")) trustProjectOf(cwd, catalogEnv)
  return readHelpCatalog({
    roots: checkProjectPlugins(
      computePluginRoots(cliRoot, env, cwd, agentHome),
      catalogEnv,
      agentHome,
    ).roots,
    config: loadPluginEnabledOverrides(),
    env: { disable: env.MINIMAL_AGENT_DISABLE_PLUGINS, enable: env.MINIMAL_AGENT_ENABLE_PLUGINS },
    cli: {
      disable: [
        ...collectFlagValues(rawArgv, "--disable-plugin"),
        ...(noAgentsMd ? ["agents-md"] : []),
      ],
      enable: [...collectFlagValues(rawArgv, "--enable-plugin"), ...dryRunEnableIds(rawArgv, env)],
    },
    platform: resolveEffectivePlatform({
      cli: platformIdx === -1 ? undefined : rawArgv[platformIdx + 1],
      env: env.MINIMAL_AGENT_PLATFORM,
    }).platform,
  })
}

/** Prepared CLI state consumed by `src/index.ts`. */
export interface EntrypointArgs {
  /** Normalized long-form argv. */
  readonly args: string[]
  /** Loaded user config: core runtime keys plus the CLI terminal keys. */
  readonly userConfig: CliUserConfig
  /** Fully resolved CLI/env/config options. */
  readonly opts: CliOptions
  /** Planned top-level command and capability profile. */
  readonly commandPlan: CommandPlan
  /** Startup tree visibility, exposed as a named value for call-site clarity. */
  readonly showHeader: boolean
  /** Read an inline-or-spaced flag value from normalized args. */
  readonly readFlagValue: (name: string) => string | undefined
  /**
   * Concurrency cap of a tool wave, resolved ONCE for the process: env \>
   * config \> CLI default (see `config/concurrency-cap.ts`). `main()` gives
   * this one value to each route (REPL, event stream, host mode).
   */
  readonly maxConcurrentToolCalls: number
  /** Resolve the one-shot prompt, reading stdin only for the `-` sentinel. */
  readonly extractPrompt: (stdin?: PromptInput) => Promise<string | null>
}

/**
 * Normalize argv and apply the entrypoint's early side effects.
 *
 * This intentionally does not discover providers, load plugins, or resolve
 * auth. It only prepares the values needed for the rest of startup.
 */
export function prepareEntrypointArgs(input: PrepareEntrypointArgsInput): EntrypointArgs {
  const stderr = input.stderr ?? process.stderr
  const exit = input.exit ?? ((code: number): never => process.exit(code))

  const dashTypos = findDashTypos(input.rawArgv)
  if (dashTypos.length > 0) {
    stderr.write(`${formatDashTypoError(dashTypos)}\n`)
    exit(2)
  }

  // Help resolves from raw argv, before `normalizeArgs` (which rewrites
  // `sessions dump` to `--dump` and loses the path), and before every env
  // write, config load, auth, network, and plugin step (SPEC-HELP R-14, R-18).
  const helpRequest = resolveHelpRequest(input.rawArgv, builtinRegistry())
  if (helpRequest !== undefined) {
    exit(writeHelp(helpRequest, input, stderr))
  }

  // `version`, `--version`, `-V` (plan 2.1): build info only, exit 0. Before
  // every env write, config load, auth, network, and plugin step.
  if (isVersionRequest(input.rawArgv, builtinRegistry())) {
    ;(input.stdout ?? process.stdout).write(renderVersion(input.rawArgv))
    exit(0)
  }

  // An unknown flag stops here with exit 2 (plan 2.3), instead of booting a
  // session. The plugin catalog (flags of plugin `cli` commands) is read
  // only when the registry does not know a token, so a normal run pays
  // nothing for it.
  const unknownFlag = findUnknownFlagWithPlugins(input)
  if (unknownFlag !== undefined) {
    stderr.write(`${formatUnknownFlag(unknownFlag)}\n`)
    exit(2)
  }

  const args = normalizeArgs(input.rawArgv)

  // The resolver does not read `--help=x` or `-h=x`. Keep root help for a raw
  // token of that form only. `--prompt=--help` is a prompt value, like
  // `--prompt=-h`, so match the raw token, not the normalized `--help`.
  if (input.rawArgv.some((a) => a.startsWith("--help=") || a.startsWith("-h="))) {
    exit(writeHelp({ kind: "help", path: [] }, input, stderr))
  }

  if (args.includes("--debug")) {
    input.env.DEBUG = "1"
  }
  if (args.includes("--verbose")) {
    input.env.VERBOSE = "1"
  }
  if (args.includes("--show-hidden-chars")) {
    input.env.MINIMAL_AGENT_SHOW_HIDDEN_CHARS = "1"
  }
  // ma-hooks-plugin reads MA_TRUST_HOOKS when it loads, so set it here,
  // before any plugin step.
  if (args.includes("--trust-hooks")) {
    input.env.MA_TRUST_HOOKS = "1"
  }
  if (args.includes("--trust-project-plugins")) {
    trustProjectOf(input.cwd, input.env)
  }

  // `--startup-profile <path>` (sub-agent inherit): read it before every
  // tier that it replaces. A missing or invalid file is fatal (SPEC 6.3).
  const profileLoad = loadStartupProfileArg(args)
  if (!profileLoad.ok) {
    stderr.write(`${profileLoad.message}\n`)
    exit(2)
  }
  const startupProfile = profileLoad.ok ? profileLoad.value : undefined

  const userConfig = loadCliUserConfig()
  let systemPromptOverrides
  try {
    systemPromptOverrides = resolveSystemPromptOverridesForStartup({
      args,
      env: input.env,
      config: userConfig,
      profile: startupProfile?.profile.systemPrompt,
    })
  } catch (e) {
    if (e instanceof SystemPromptOverrideError) {
      stderr.write(`${e.message}\n`)
      exit(2)
    }
    throw e
  }
  const opts = (() => {
    try {
      return parseCliOptions(
        args,
        userConfig,
        input.env,
        parseFormatterCommand,
        systemPromptOverrides,
        startupProfile,
      )
    } catch (e) {
      if (e instanceof CliFlagError) {
        stderr.write(`fatal: ${e.message}\n`)
        exit(2)
      }
      throw e
    }
  })()
  // On stderr in each mode: stdout can be a protocol stream.
  for (const line of opts.optionWarnings) stderr.write(`[minimal-agent] warn: ${line}\n`)
  const commandPlan = planCommand({
    dumpArg: opts.dumpArg,
    wantListSessions: opts.wantListSessions,
    wantUsage: opts.wantUsage,
    wantListFlags: opts.wantListFlags,
    wantListSpinners: opts.wantListSpinners,
    wantListModels: opts.wantListModels,
    wantListModelsLive: opts.wantListModelsLive,
    wantListProviders: opts.wantListProviders,
    wantListPlugins: opts.wantListPlugins,
    wantLogin: opts.wantLogin,
    wantLogout: opts.wantLogout,
    wantAuthStatus: opts.wantAuthStatus,
    wantHostMode: opts.hostModeId !== undefined,
  })

  setStartupTreeVisible(opts.showHeader)

  if (opts.sessionIdArg !== undefined) {
    try {
      setSessionId(opts.sessionIdArg)
    } catch (e) {
      stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
      exit(2)
    }
  }

  if (opts.resumeSameArg !== undefined) {
    try {
      const match = matchSessionTarget(opts.resumeSameArg, input.cwd)
      if (match.kind === "resolved") {
        setSessionId(match.sid)
      } else {
        const none = `no saved sessions found for --resume-same-sid ${opts.resumeSameArg}`
        stderr.write(`error: ${sessionTargetFailureText(match, none)}\n`)
        exit(1)
      }
    } catch (e) {
      stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
      exit(2)
    }
  }

  const readFlagValue = makeReadFlagValue(args)

  return {
    args,
    userConfig,
    opts,
    commandPlan,
    showHeader: opts.showHeader,
    readFlagValue,
    maxConcurrentToolCalls: resolveCliMaxConcurrentToolCalls(
      input.env,
      userConfig.maxConcurrentToolCalls,
    ),
    extractPrompt: (stdin = process.stdin) => extractPrompt(args, stdin),
  }
}

/**
 * The first flag in raw argv that neither the built-in registry nor an
 * enabled plugin's manifest `cli` commands declare, or undefined.
 */
function findUnknownFlagWithPlugins(input: PrepareEntrypointArgsInput): string | undefined {
  const reg = builtinRegistry()
  if (findUnknownFlag(input.rawArgv, reg) === undefined) return undefined
  const catalog = (
    input.helpCatalog ?? (() => defaultHelpCatalog(input.rawArgv, input.env, input.cwd))
  )()
  const pluginFlags = catalog.flatMap((entry) => commandFlags(entry.cli?.commands ?? []))
  return findUnknownFlag(input.rawArgv, reg, pluginFlags)
}

/**
 * Write help or a help error and return the exit code: 0 for help on
 * stdout, 2 for an unknown help path on stderr (R-17, R-32). Color is
 * decided per stream (R-29).
 */
function writeHelp(
  resolved: HelpRequest,
  input: PrepareEntrypointArgsInput,
  stderr: EntrypointStderr,
): number {
  // The catalog is read at most once, and only for root help and host-mode
  // help (M-10). Command help and a help error need no plugin data.
  let cached: readonly CatalogCliEntry[] | undefined
  const catalog = (): readonly CatalogCliEntry[] => {
    cached ??= (
      input.helpCatalog ?? (() => defaultHelpCatalog(input.rawArgv, input.env, input.cwd))
    )()
    return cached
  }
  // `--host-mode <id> --help` (R-19): an unknown id is a help error, the
  // same format and exit code as an unknown command (R-17, R-32).
  const found = resolved.kind === "host-mode" ? findHostMode(catalog(), resolved.id) : undefined
  const req: HelpRequest =
    resolved.kind === "host-mode" && found === undefined
      ? {
          kind: "unknown",
          at: ["--host-mode"],
          token: resolved.id,
          suggestions: suggest(resolved.id, usableHostModeIds(catalog())),
          subject: "host-mode",
        }
      : resolved
  const code = req.kind === "unknown" ? 2 : 0
  if (input.printHelp) {
    input.printHelp(req)
    return code
  }
  const noColor = input.rawArgv.includes("--no-color")
  const stdout = input.stdout ?? process.stdout
  // JSON help (R-30, Q-4): `--output-format json` or its `--json` alias.
  // An unknown help path keeps the text error on stderr and exit 2, also
  // with `--json`: v1 has no JSON error format.
  const json = wantsJsonHelp(input.rawArgv)
  if (req.kind === "host-mode" && found !== undefined) {
    if (json) stdout.write(renderHostModeHelpJson(found))
    else printHostModeHelp(stdout, found, { noColor, env: input.env })
  } else if (req.kind === "help") {
    const plugins = {
      catalog: req.path.length === 0 ? catalog() : [],
      ...(req.all === true ? { all: true } : {}),
    }
    if (json) printHelpJson(stdout, req.path, plugins)
    else printHelp(stdout, { path: req.path, noColor, env: input.env, ...plugins })
  } else if (req.kind === "unknown") {
    const errOut: HelpOutput = {
      write: (s: string) => stderr.write(s),
      isTTY: (stderr as { readonly isTTY?: boolean }).isTTY,
    }
    printHelpError(errOut, req, { noColor, env: input.env })
  }
  return code
}

function makeReadFlagValue(args: readonly string[]): (name: string) => string | undefined {
  return (name: string): string | undefined => {
    const eq = args.find((a) => a.startsWith(`${name}=`))
    if (eq) return eq.slice(name.length + 1)
    const idx = args.indexOf(name)
    if (idx !== -1 && args[idx + 1]) return args[idx + 1]
    return undefined
  }
}

async function extractPrompt(args: readonly string[], stdin: PromptInput): Promise<string | null> {
  const src = extractPromptFromArgs(args)
  if (src.kind === "literal") return src.text
  if (src.kind === "stdin") {
    const chunks: Buffer[] = []
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString("utf-8").trim()
  }
  return null
}
