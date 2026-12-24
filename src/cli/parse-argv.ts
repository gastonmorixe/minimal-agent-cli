/**
 * CLI argument resolution for the agent entry point.
 *
 * Pure flag/env/config precedence logic lifted out of `src/index.ts` so the
 * entry point stays a thin composition root. This module does NO I/O and has
 * NO side effects: it reads a pre-normalized `args` array plus the loaded
 * user config and the process environment, and returns a fully-resolved
 * {@link CliOptions} struct. The side-effecting parts of startup (the
 * `--help` short-circuit, `setSessionId`, `setStartupTreeVisible`, env-var
 * propagation) stay in the entry point, keyed off these resolved values.
 *
 * The precedence ladder is uniform across options: CLI flag then env var
 * then config file then built-in default.
 *
 * @module cli/parse-argv
 */

import {
  resolveCacheAnchor,
  resolveThinkingHistory,
  type ThinkingHistoryMode,
} from "@minimal-agent/core/host/cache-flags"
import {
  type CacheTtl,
  type CacheTtlSource,
  resolveCacheTtl,
} from "@minimal-agent/core/host/cache-ttl"
import { resolveSubagentUnclampedTools } from "@minimal-agent/core/host/config"
import { type EffortSource, resolveEffort } from "@minimal-agent/core/host/effort-resolution"
import { namePolicyFromTools } from "@minimal-agent/core/host/startup-profile"
import type { SystemPromptOverrides } from "@minimal-agent/core/host/system-prompt-overrides"
import type { ProxySpeedupConfig } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import type { StartupProfile } from "@minimal-agent/core/plugin-api/types/startup-profile"
import type { ToolNamePolicy } from "@minimal-agent/core/sdk/tool-filter"

import type { CliUserConfig } from "../config/terminal-config.ts"
import { isDebugRequested } from "./debug-gate.ts"
import { FLAGS_NO_VALUE, FLAGS_WITH_VALUES } from "./extract-prompt.ts"
import { resolveHeaderFormat, resolveShowHeader } from "./non-interactive-defaults.ts"
import { type OutputFormat, resolveOutputFormat } from "./output-format.ts"
import { type PrintFormat, parsePrintFormat } from "./print-format.ts"

/** A minimal view of the process environment this resolver reads. */
export type EnvLike = Record<string, string | undefined>

/**
 * Parse a formatter command string into argv. Injected by the caller so this
 * pure `cli/` module never imports the host tree (keeps the core→host ratchet
 * green). The entry point passes the host's `parseFormatterCommand`.
 */
export type FormatterParser = (raw: string) => string[]

/** User-facing CLI usage error (missing flag value, etc.). */
export class CliFlagError extends Error {
  readonly name = "CliFlagError"
}

/**
 * CLI-level tool name policy (`--tools` / `--no-tools`).
 * Alias of the SDK {@link ToolNamePolicy} — single source of truth.
 */
export type CliToolFilter = ToolNamePolicy

/**
 * The two forms of `--proxy-speedup-endpoint`: with a native `--provider`, or
 * through the `generic-endpoint` provider.
 */
export type ProxyFlagForm = "native" | "generic"

/**
 * Every CLI/env/config-derived value the entry point needs, fully resolved.
 * Field names mirror the historical module-scope constants in `index.ts` so
 * the entry point can destructure this struct 1:1.
 */
export interface CliOptions {
  readonly model: string | undefined
  readonly cliToolFilter: CliToolFilter
  /**
   * `--subagent-unclamped-tools` / `--no-subagent-unclamped-tools`: opt out of
   * clamping spawned sub-agent tools to the lead tool set.
   */
  readonly subagentUnclampedTools: boolean
  readonly provider: string | undefined
  readonly endpoint: string | undefined
  readonly format: string | undefined
  readonly authType: "api-key" | "bearer" | "none" | "custom-header" | undefined
  readonly apiKey: string | undefined
  readonly authHeader: string | undefined
  /**
   * The delta proxy key (`--proxy-speedup-key`), sent as `X-Delta-Proxy-Key`.
   * Set only on a `generic-endpoint` run: from the speedup flags, or from the
   * inherited `MINIMAL_AGENT_PROXY_KEY`. Never the provider credential.
   */
  readonly proxyKey: string | undefined
  /**
   * The upstream URL for the delta proxy (`--proxy-speedup-upstream`), sent
   * as `X-Delta-Upstream`. Set only on a `generic-endpoint` run: from the
   * speedup flags, or from the inherited `MINIMAL_AGENT_PROXY_UPSTREAM`.
   */
  readonly proxyUpstream: string | undefined
  /**
   * The delta proxy of a native provider: `--proxy-speedup-endpoint` with an
   * explicit `--provider` other than `generic-endpoint`. Core sends the
   * requests of that provider through it. `key` is a secret: do not print,
   * save or publish it.
   */
  readonly proxySpeedup: ProxySpeedupConfig | undefined
  /**
   * The form that the `--proxy-speedup-endpoint` flag selected. Unset with no
   * flag: an endpoint from the env is there again at the next run.
   */
  readonly proxyFlagForm: ProxyFlagForm | undefined
  /** One line for each given option that this run ignores. No line has a value. */
  readonly optionWarnings: readonly string[]
  /** `--api-key` is given with a native proxy form, which ignores it. */
  readonly apiKeyIgnored: boolean
  readonly providerModel: string | undefined
  readonly effortLevels: string[] | undefined
  readonly contextWindow: number | undefined
  readonly maxOutputTokens: number | undefined
  readonly cliCredentialName: string | undefined
  readonly wantListModels: boolean
  /** Live catalogs: `--list-models-live` / `providers models-live`. */
  readonly wantListModelsLive: boolean
  readonly wantListProviders: boolean
  readonly listModelsProvider: string | undefined
  /** Inspection command print format (`--print-format`). */
  readonly printFormat: PrintFormat
  readonly wantListFlags: boolean
  readonly wantListPlugins: boolean
  readonly wantListSpinners: boolean
  readonly wantJsonOutput: boolean
  /**
   * The resolved non-interactive output format (`text` | `json` |
   * `stream-json`). Precedence: a valid `--output-format` value wins, then the
   * `--json` alias (mirrored by `wantJsonOutput`), then `text`. See
   * {@link resolveOutputFormat}.
   */
  readonly outputFormat: OutputFormat
  /**
   * `--diagnostics`: on the `json` route, write every line as a session log
   * entry (`{v:1, ch:"event"|"diag", ...}`), diagnostics included (S39).
   */
  readonly wantDiagnostics: boolean
  /** `--debug` (or `DEBUG=1`): mirror diagnostics to stderr outside the TUI (S38). */
  readonly debug: boolean
  /** The `--output-schema` value: a file path, or inline JSON when it starts with `{` (R7). */
  readonly outputSchemaPath: string | undefined
  /** `--strict`: ask the provider to enforce `--output-schema` (SPEC-ONESHOT R6). */
  readonly strict: boolean
  /** `--append-system-prompt <text>` (SPEC-ONESHOT R8). */
  readonly appendSystemPrompt: string | undefined
  /** `--append-system-prompt-file <path>` (SPEC-ONESHOT R8). Read later, at run setup. */
  readonly appendSystemPromptFile: string | undefined
  /** `--temperature <n>`, else `MINIMAL_AGENT_TEMPERATURE` (SPEC-ONESHOT R9). Finite. */
  readonly temperature: number | undefined
  /** `--schema-retries <n>`: 0 to 5, default 0 (SPEC-ONESHOT R12). */
  readonly schemaRetries: number
  /** `--bare`: only the plugins the run needs, no AGENTS.md (SPEC-ONESHOT R13). */
  readonly bare: boolean
  /** `--input-format`: `text` (default) or `open-responses` (SPEC-ONESHOT R15). */
  readonly inputFormat: InputFormat
  readonly spinnerName: string | undefined
  readonly showHeader: boolean
  /** Header template for plugins, or undefined. See `resolveHeaderFormat`. */
  readonly headerFormat: string | undefined
  readonly effort: string | undefined
  readonly effortSource: EffortSource | undefined
  readonly thinkingDisplay: "summarized" | "omitted" | undefined
  readonly speed: "normal" | "fast"
  readonly speedFast: boolean
  readonly serviceTier: string | undefined
  readonly cacheTtl: CacheTtl
  readonly cacheTtlSource: CacheTtlSource
  readonly cacheAnchor: boolean
  readonly thinkingHistory: ThinkingHistoryMode
  /** Both prompt-cache flags as one spreadable session-deps fragment. */
  readonly cacheFlags: { cacheAnchor: boolean; thinkingHistory: ThinkingHistoryMode }
  readonly systemPromptOverrides: SystemPromptOverrides
  readonly formatterExplicitArg: string[] | undefined
  readonly formatterExtraArgs: string[]
  readonly resumeArg: string | undefined
  readonly resumeSameArg: string | undefined
  readonly effectiveResumeArg: string | undefined
  readonly sessionIdArg: string | undefined
  readonly wantListSessions: boolean
  readonly sessionsQuery: string | undefined
  readonly wantUsage: boolean
  readonly usagePeriod: string | undefined
  readonly dumpArg: string | undefined
  readonly dumpFormatArg: string
  readonly dumpPaths: boolean
  readonly wantLogin: boolean
  readonly wantLogout: boolean
  readonly wantAuthStatus: boolean
  /**
   * `--host-mode <id>` — hands the whole process to the matching plugin
   * `hostModes[]` entry after full boot (the plugin host-mode dispatch slot).
   * `undefined` when the flag is absent; `planCommand` only selects the
   * `"host-mode"` command when this is set.
   */
  readonly hostModeId: string | undefined
  /**
   * `--startup-profile <path>`, read and validated at entry. The lowest CLI
   * tier: it replaces env and config for the profile fields. `undefined`
   * when the flag is absent.
   */
  readonly startupProfile: LoadedStartupProfile | undefined
}

/** A startup profile read from `--startup-profile`, with its path. */
export interface LoadedStartupProfile {
  readonly path: string
  readonly profile: StartupProfile
}

/**
 * Read the value following a `--flag` token, or the inline `--flag=value`
 * form. Returns `undefined` when the flag is absent or has no value.
 */
function makeReadFlagValue(args: readonly string[]): (name: string) => string | undefined {
  return (name: string): string | undefined => {
    const eq = args.find((a) => a.startsWith(`${name}=`))
    if (eq) return eq.slice(name.length + 1)
    const idx = args.indexOf(name)
    if (idx !== -1 && args[idx + 1]) return args[idx + 1]
    return undefined
  }
}

/** The token after `flag`, unless it is missing or is itself the next flag. */
function valueAfter(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("-") ? args[idx + 1] : undefined
}

/**
 * `--effort` / `-e` takes a level token. A following flag is not a level —
 * `--effort --fast` used to set effort to the literal `"--fast"` and then
 * fail as `effort "--fast" is not supported`.
 */
function readEffortFlag(args: readonly string[]): string | undefined {
  const idx = args.indexOf("--effort")
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (next === undefined || next === "" || next.startsWith("-")) {
    const got = next ? ` Got ${JSON.stringify(next)}.` : ""
    const hint =
      next?.startsWith("-") === true
        ? ` That looks like another flag. Pass \`--effort <level>\` before ${JSON.stringify(next)}.`
        : ""
    throw new CliFlagError(`--effort requires a level (low, medium, high, xhigh).${got}${hint}`)
  }
  return next
}

/**
 * `--temperature <n>` (or `MINIMAL_AGENT_TEMPERATURE`): a finite number.
 * The flag wins over the env value. Anything else is a usage error (exit 2).
 * The model check (D4) happens in core per request, not here.
 */
export function parseTemperature(
  input: { readonly source: string; readonly raw: string } | undefined,
): number | undefined {
  if (input === undefined) return undefined
  const text = input.raw.trim()
  const value = text === "" ? Number.NaN : Number(text)
  if (!Number.isFinite(value)) {
    throw new CliFlagError(
      `${input.source} requires a finite number. Got ${JSON.stringify(input.raw)}.`,
    )
  }
  return value
}

/**
 * `--context-window <tokens>` / `--max-output-tokens <tokens>` (or env): a
 * positive safe integer. Flag wins over env; invalid values throw exit 2.
 */
export function parsePositiveTokenLimit(
  input: { readonly source: string; readonly raw: string } | undefined,
): number | undefined {
  if (input === undefined) return undefined
  const text = input.raw.trim()
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CliFlagError(
      `${input.source} requires a positive integer. Got ${JSON.stringify(input.raw)}.`,
    )
  }
  return value
}

/** The largest `--schema-retries` value (SPEC-ONESHOT R12). */
const MAX_SCHEMA_RETRIES = 5

/**
 * `--schema-retries <n>`: an integer from 0 to 5. Absent: 0. Anything else
 * is a usage error (exit 2).
 */
export function parseSchemaRetries(raw: string | undefined): number {
  if (raw === undefined) return 0
  const text = raw.trim()
  const value = /^\d+$/.test(text) ? Number(text) : Number.NaN
  if (!Number.isInteger(value) || value > MAX_SCHEMA_RETRIES) {
    throw new CliFlagError(
      `--schema-retries requires an integer from 0 to ${MAX_SCHEMA_RETRIES}. Got ${JSON.stringify(raw)}.`,
    )
  }
  return value
}

/** The `--input-format` values (SPEC-ONESHOT R15). */
export type InputFormat = "text" | "open-responses"

/**
 * `--input-format <text|open-responses>`. Absent: `text`. Any other value
 * (or a missing value) is a usage error (exit 2).
 */
export function parseInputFormat(args: readonly string[]): InputFormat {
  const idx = args.indexOf("--input-format")
  if (idx === -1) return "text"
  const value = args[idx + 1]
  if (value === "text" || value === "open-responses") return value
  const got = value === undefined ? "" : ` Got ${JSON.stringify(value)}.`
  throw new CliFlagError(`--input-format requires text or open-responses.${got}`)
}

/**
 * The CLI tier of the anchor flag: `--cache-anchor` gives `true`,
 * `--no-cache-anchor` gives `false`. With both, the last one wins. Neither
 * gives `{}` (the env and config tiers decide).
 */
function cacheAnchorCli(args: readonly string[]): { cli?: boolean } {
  const on = args.lastIndexOf("--cache-anchor")
  const off = args.lastIndexOf("--no-cache-anchor")
  if (on === -1 && off === -1) return {}
  return { cli: on > off }
}

/**
 * The CLI tier of the unclamped-tools flag: `--subagent-unclamped-tools` gives
 * `true`, `--no-subagent-unclamped-tools` gives `false`. With both, the last
 * one wins. Neither gives `{}` (the profile, env, and config tiers decide).
 */
function subagentUnclampedToolsCli(args: readonly string[]): { cli?: boolean } {
  const on = args.lastIndexOf("--subagent-unclamped-tools")
  const off = args.lastIndexOf("--no-subagent-unclamped-tools")
  if (on === -1 && off === -1) return {}
  return { cli: on > off }
}

type SelectionFlag = "--model" | "--provider" | "--credential-name"

/** Read selection flags without interpreting prompt text or host-mode args as flags. */
function readSelectionFlags(args: readonly string[]): Partial<Record<SelectionFlag, string>> {
  const values: Partial<Record<SelectionFlag, string>> = {}
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === "--host-mode") break
    const next = args[i + 1]
    if (flag === "--prompt") {
      i++
      continue
    }
    if (flag === "--model" || flag === "--provider" || flag === "--credential-name") {
      // `sessions` validates its own model filter.
      if (flag === "--model" && args.includes("--sessions")) continue
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new CliFlagError(`${flag} requires a value.`)
      }
      values[flag] ??= next
      i++
    } else if (FLAGS_WITH_VALUES.has(flag) && next !== undefined && !next.startsWith("-")) {
      i++
    }
  }
  return values
}

type ProxySpeedupFlag =
  | "--proxy-speedup-endpoint"
  | "--proxy-speedup-key"
  | "--proxy-speedup-surface"
  | "--proxy-speedup-upstream"

function isProxySpeedupFlag(flag: string): flag is ProxySpeedupFlag {
  return (
    flag === "--proxy-speedup-endpoint" ||
    flag === "--proxy-speedup-key" ||
    flag === "--proxy-speedup-surface" ||
    flag === "--proxy-speedup-upstream"
  )
}

/**
 * Read proxy-speedup flags while stopping at `--` and `--host-mode`, skipping
 * value tokens of preceding flags (like `--prompt`), and validating operands.
 */
function readProxySpeedupFlags(args: readonly string[]): Partial<Record<ProxySpeedupFlag, string>> {
  const values: Partial<Record<ProxySpeedupFlag, string>> = {}
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (token === "--" || token === "--host-mode") break
    if (token === "--prompt") {
      i++
      continue
    }
    const eq = token.startsWith("--") ? token.indexOf("=") : -1
    if (eq !== -1) {
      const flag = token.slice(0, eq)
      if (isProxySpeedupFlag(flag)) {
        const val = token.slice(eq + 1).trim()
        if (val === "" || (flag !== "--proxy-speedup-key" && val.startsWith("-"))) {
          throw new CliFlagError(`${flag} requires a value.`)
        }
        values[flag] ??= val
      }
      continue
    }
    if (isProxySpeedupFlag(token)) {
      const next = args[i + 1]
      const trimmed = next?.trim()
      const missingOrFlag =
        trimmed === undefined ||
        trimmed === "" ||
        (token === "--proxy-speedup-key"
          ? trimmed === "--" ||
            trimmed.startsWith("--") ||
            FLAGS_WITH_VALUES.has(trimmed) ||
            FLAGS_NO_VALUE.has(trimmed)
          : trimmed.startsWith("-"))
      if (missingOrFlag) {
        throw new CliFlagError(`${token} requires a value.`)
      }
      values[token] ??= trimmed
      i++
    } else if (
      FLAGS_WITH_VALUES.has(token) &&
      args[i + 1] !== undefined &&
      !args[i + 1].startsWith("-")
    ) {
      i++
    }
  }
  return values
}

/**
 * True when `--api-key` is a flag of this run. The args after `--` are text,
 * and the args after `--host-mode` belong to that mode.
 */
function hasApiKeyFlag(args: readonly string[]): boolean {
  const end = args.findIndex((a) => a === "--" || a === "--host-mode")
  const own = end === -1 ? args : args.slice(0, end)
  return own.some((a) => a === "--api-key" || a.startsWith("--api-key="))
}

/**
 * The options that the native proxy form ignores, one line each. A line never
 * has the value: it can be a secret.
 */
function nativeProxyWarnings(
  apiKeyIgnored: boolean,
  upstreamFlag: string | undefined,
  env: EnvLike,
  configApiKey: string | undefined,
): string[] {
  const out: string[] = []
  if (upstreamFlag === undefined && env.MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM?.trim()) {
    out.push(
      "MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM is ignored with a native --provider. " +
        "Use --proxy-speedup-upstream to set the upstream.",
    )
  }
  const keySources = [
    ...(apiKeyIgnored ? ["--api-key"] : []),
    ...(env.MINIMAL_AGENT_API_KEY?.trim() ? ["MINIMAL_AGENT_API_KEY"] : []),
    ...(configApiKey?.trim() ? ["apiKey in the config file"] : []),
  ]
  for (const source of keySources) {
    out.push(`${source} is ignored with a native --provider. The stored credential is used.`)
  }
  return out
}

/** The raw token after `flag` (a leading dash is allowed). */
function rawAfter(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined
}

/**
 * Resolve every CLI option from the normalized args, loaded user config, and
 * environment. Pure: no I/O, no process mutation.
 *
 * @param args - Normalized argv (post `normalizeArgs`, sans `node`/script).
 * @param userConfig - The loaded `~/.minimal-agent/config.json` values.
 * @param env - The process environment (only read).
 * @param parseFormatter - Host-provided formatter-command parser (injected so
 *   this module stays host-free).
 * @returns The fully-resolved option struct.
 */
export function parseCliOptions(
  args: readonly string[],
  userConfig: CliUserConfig,
  env: EnvLike,
  parseFormatter: FormatterParser,
  systemPromptOverrides: SystemPromptOverrides = {},
  startupProfile?: LoadedStartupProfile,
): CliOptions {
  const profile = startupProfile?.profile
  const readFlagValue = makeReadFlagValue(args)

  const selection = readSelectionFlags(args)
  const model = selection["--model"]
  const cliProvider = selection["--provider"]
  const proxyFlags = readProxySpeedupFlags(args)
  const cliProxySpeedupEndpoint = proxyFlags["--proxy-speedup-endpoint"]
  const envProxySpeedupEndpoint = env.MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT?.trim() || undefined
  const proxySpeedupKey =
    proxyFlags["--proxy-speedup-key"] ?? (env.MINIMAL_AGENT_PROXY_SPEEDUP_KEY?.trim() || undefined)
  const proxySpeedupSurface =
    proxyFlags["--proxy-speedup-surface"] ??
    (env.MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE?.trim() || undefined)
  const cliProxySpeedupUpstream = proxyFlags["--proxy-speedup-upstream"]
  // The endpoint FLAG with a native `--provider`: the provider stays, and core
  // sends its requests through the proxy. An endpoint that is only in the env
  // does not apply to an explicit `--provider` (the opt-out).
  const nativeProxyEndpoint =
    cliProvider !== undefined && cliProvider.trim() !== "generic-endpoint"
      ? cliProxySpeedupEndpoint
      : undefined
  // The upstream gets the stored credential of the provider. So only the flag
  // can set it: an env value can be left from a run with a different provider.
  const proxySpeedup: ProxySpeedupConfig | undefined =
    nativeProxyEndpoint === undefined
      ? undefined
      : {
          endpoint: nativeProxyEndpoint,
          ...(proxySpeedupKey ? { key: proxySpeedupKey } : {}),
          ...(cliProxySpeedupUpstream ? { upstream: cliProxySpeedupUpstream } : {}),
          ...(proxySpeedupSurface ? { surface: proxySpeedupSurface } : {}),
        }
  const apiKeyIgnored = proxySpeedup !== undefined && hasApiKeyFlag(args)
  const optionWarnings = proxySpeedup
    ? nativeProxyWarnings(apiKeyIgnored, cliProxySpeedupUpstream, env, userConfig.apiKey)
    : []
  const proxyFlagForm: ProxyFlagForm | undefined =
    cliProxySpeedupEndpoint === undefined ? undefined : proxySpeedup ? "native" : "generic"
  // Any other active form replaces the provider with `generic-endpoint`.
  const genericProxySpeedup =
    proxySpeedup === undefined &&
    (cliProxySpeedupEndpoint !== undefined ||
      (envProxySpeedupEndpoint !== undefined && cliProvider === undefined))
  // The proxy key and upstream go out as `X-Delta-Proxy-Key` and
  // `X-Delta-Upstream`, never as provider auth. In the generic proxy form they
  // come from the speedup flags. A sub-agent on `generic-endpoint` has no
  // speedup flag, so it reads the internal env that the lead published (the
  // same way as `MINIMAL_AGENT_API_KEY`). A native provider does not get them
  // here: these two fields go to `process.env`, `proxySpeedup` does not.
  const genericEndpointRun =
    (cliProvider ?? (env.MINIMAL_AGENT_PROVIDER?.trim() || undefined)) === "generic-endpoint"
  const proxyKey = genericProxySpeedup
    ? proxySpeedupKey
    : genericEndpointRun
      ? env.MINIMAL_AGENT_PROXY_KEY?.trim() || undefined
      : undefined
  const proxyUpstream = genericProxySpeedup
    ? (cliProxySpeedupUpstream ?? (env.MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM?.trim() || undefined))
    : genericEndpointRun
      ? env.MINIMAL_AGENT_PROXY_UPSTREAM?.trim() || undefined
      : undefined

  const provider = genericProxySpeedup ? "generic-endpoint" : cliProvider
  const endpoint = genericProxySpeedup
    ? (cliProxySpeedupEndpoint ?? envProxySpeedupEndpoint)
    : (readFlagValue("--endpoint") ?? env.MINIMAL_AGENT_ENDPOINT ?? userConfig.endpoint)
  const format = genericProxySpeedup
    ? (proxySpeedupSurface ?? "openai-chat-delta")
    : (readFlagValue("--format") ??
      readFlagValue("--surface") ??
      env.MINIMAL_AGENT_FORMAT ??
      env.MINIMAL_AGENT_SURFACE ??
      userConfig.format)
  // The provider credential uses the same sources in the generic proxy form.
  // The proxy forwards the provider auth header to the upstream unchanged.
  const authTypeRaw =
    readFlagValue("--auth-type") ?? env.MINIMAL_AGENT_AUTH_TYPE ?? userConfig.authType
  const authType =
    authTypeRaw === "api-key" ||
    authTypeRaw === "bearer" ||
    authTypeRaw === "none" ||
    authTypeRaw === "custom-header"
      ? authTypeRaw
      : undefined
  const apiKey = readFlagValue("--api-key") ?? env.MINIMAL_AGENT_API_KEY ?? userConfig.apiKey
  const authHeader =
    readFlagValue("--auth-header") ?? env.MINIMAL_AGENT_AUTH_HEADER ?? userConfig.authHeader
  const providerModel = genericProxySpeedup
    ? (readFlagValue("--provider-model") ?? env.MINIMAL_AGENT_PROVIDER_MODEL)
    : (readFlagValue("--provider-model") ??
      env.MINIMAL_AGENT_PROVIDER_MODEL ??
      userConfig.providerModel)
  // Generic endpoint effort ladder. Comma-separated levels the ad-hoc model
  // advertises (e.g. "low,medium,high"), so `--effort <level>` is accepted for
  // a runtime-configured backend whose codec defaults declare none.
  const effortLevelsRaw =
    readFlagValue("--effort-levels") ?? env.MINIMAL_AGENT_EFFORT_LEVELS ?? undefined
  const effortLevels: string[] | undefined = effortLevelsRaw
    ? effortLevelsRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
    : genericProxySpeedup
      ? undefined
      : userConfig.effortLevels
  const hasFlag = (name: string): boolean =>
    args.includes(name) || args.some((a) => a.startsWith(`${name}=`))
  const contextWindow = parsePositiveTokenLimit(
    hasFlag("--context-window")
      ? { source: "--context-window", raw: readFlagValue("--context-window") ?? "" }
      : env.MINIMAL_AGENT_CONTEXT_WINDOW?.trim()
        ? { source: "MINIMAL_AGENT_CONTEXT_WINDOW", raw: env.MINIMAL_AGENT_CONTEXT_WINDOW }
        : undefined,
  )
  const maxOutputTokens = parsePositiveTokenLimit(
    hasFlag("--max-output-tokens")
      ? { source: "--max-output-tokens", raw: readFlagValue("--max-output-tokens") ?? "" }
      : env.MINIMAL_AGENT_MAX_OUTPUT_TOKENS?.trim()
        ? { source: "MINIMAL_AGENT_MAX_OUTPUT_TOKENS", raw: env.MINIMAL_AGENT_MAX_OUTPUT_TOKENS }
        : undefined,
  )
  const cliCredentialName = selection["--credential-name"]

  const wantListModels = args.includes("--list-models")
  const wantListModelsLive = args.includes("--list-models-live")
  const wantListProviders = args.includes("--list-providers")
  // Provider filter for whichever models command won (live preferred if both).
  const listModelsProvider =
    valueAfter(args, "--list-models-live") ?? valueAfter(args, "--list-models")
  const printFormat = parsePrintFormat(
    valueAfter(args, "--print-format") ?? env.MINIMAL_AGENT_PRINT_FORMAT,
  )
  const wantListFlags = args.includes("--list-flags")
  const wantListPlugins = args.includes("--list-plugins")
  const wantListSpinners = args.includes("--list-spinners")

  const wantJsonOutput = args.includes("--json")
  // The `--output-format <text|json|stream-json>` flag. `--json` is the legacy
  // alias; a valid `--output-format` value wins over it (see resolveOutputFormat).
  const outputFormat = resolveOutputFormat({
    outputFormatFlag: valueAfter(args, "--output-format"),
    jsonFlag: wantJsonOutput,
  })
  const wantDiagnostics = args.includes("--diagnostics")
  const debug = isDebugRequested(args, env)
  // A file path or inline JSON (R7). Inline JSON starts with `{`, so the
  // `valueAfter` rule (no leading `-`) still holds.
  const outputSchemaPath = valueAfter(args, "--output-schema")
  const strict = args.includes("--strict")
  // Append text may start with `-` (a list item), so take the raw token.
  const appendSystemPrompt = readFlagValue("--append-system-prompt")
  const appendSystemPromptFile = readFlagValue("--append-system-prompt-file")
  const temperature = parseTemperature(
    args.includes("--temperature") || args.some((a) => a.startsWith("--temperature="))
      ? { source: "--temperature", raw: readFlagValue("--temperature") ?? "" }
      : env.MINIMAL_AGENT_TEMPERATURE !== undefined && env.MINIMAL_AGENT_TEMPERATURE !== ""
        ? { source: "MINIMAL_AGENT_TEMPERATURE", raw: env.MINIMAL_AGENT_TEMPERATURE }
        : undefined,
  )
  const schemaRetries = parseSchemaRetries(
    args.includes("--schema-retries") || args.some((a) => a.startsWith("--schema-retries="))
      ? (readFlagValue("--schema-retries") ?? "")
      : undefined,
  )
  const bare = args.includes("--bare") || profile?.bare === true
  const inputFormat = parseInputFormat(args)

  const headerInputs = {
    args: [...args],
    env: { HEADER: env.MINIMAL_AGENT_HEADER, HEADER_FORMAT: env.MINIMAL_AGENT_HEADER_FORMAT },
    config: { header: userConfig.header, headerFormat: userConfig.headerFormat },
  }
  const showHeader = resolveShowHeader(headerInputs)
  const headerFormat = resolveHeaderFormat(headerInputs)

  const spinnerName = rawAfter(args, "--spinner") ?? env.MINIMAL_AGENT_SPINNER ?? userConfig.spinner

  const { effort, source: effortSource } = resolveEffort({
    cli: readEffortFlag(args),
    env: env.MINIMAL_AGENT_EFFORT,
    config: userConfig.effort,
  })

  const thinkingDisplayRaw =
    readFlagValue("--thinking-display") ??
    env.MINIMAL_AGENT_THINKING_DISPLAY ??
    userConfig.thinkingDisplay
  const thinkingDisplay: "summarized" | "omitted" | undefined =
    thinkingDisplayRaw === "summarized" || thinkingDisplayRaw === "omitted"
      ? thinkingDisplayRaw
      : undefined

  const speedFast = args.includes("--fast") || env.MINIMAL_AGENT_FAST === "1"
  const speed: "normal" | "fast" = speedFast ? "fast" : "normal"

  const serviceTierIdx = args.indexOf("--service-tier")
  const serviceTier: string | undefined =
    serviceTierIdx !== -1 ? args[serviceTierIdx + 1] : env.MINIMAL_AGENT_SERVICE_TIER

  const { ttl: cacheTtl, source: cacheTtlSource } = resolveCacheTtl({
    cli: readFlagValue("--cache-ttl"),
    env: env.MINIMAL_AGENT_CACHE_TTL,
    config: userConfig.cacheTtl,
  })
  // F1/F2 prompt-cache flags: flag > env > config (the cacheTtl pattern). A
  // lead `--startup-profile` value replaces the env and config tiers (M3).
  const { enabled: cacheAnchor } = resolveCacheAnchor({
    ...cacheAnchorCli(args),
    ...(profile?.cacheAnchor !== undefined
      ? { config: profile.cacheAnchor }
      : {
          env: env.MINIMAL_AGENT_CACHE_ANCHOR,
          ...(userConfig.cacheAnchor !== undefined ? { config: userConfig.cacheAnchor } : {}),
        }),
  })
  const { mode: thinkingHistory } = resolveThinkingHistory({
    cli: readFlagValue("--thinking-history"),
    ...(profile?.thinkingHistory !== undefined
      ? { config: profile.thinkingHistory }
      : { env: env.MINIMAL_AGENT_THINKING_HISTORY, config: userConfig.thinkingHistory }),
  })
  const { enabled: subagentUnclampedTools } = resolveSubagentUnclampedTools({
    ...subagentUnclampedToolsCli(args),
    ...(profile?.subagentUnclampedTools !== undefined
      ? { config: profile.subagentUnclampedTools }
      : {
          env: env.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS,
          ...(userConfig.subagentUnclampedTools !== undefined
            ? { config: userConfig.subagentUnclampedTools }
            : {}),
        }),
  })

  const formatterExplicitArg: string[] | undefined = (() => {
    const raw = rawAfter(args, "--formatter")
    return raw ? parseFormatter(raw) : undefined
  })()

  const formatterArgsCli = readFlagValue("--formatter-args")
  const formatterExtraArgs: string[] = (() => {
    if (formatterArgsCli !== undefined) return parseFormatter(formatterArgsCli)
    const envVal = env.MINIMAL_AGENT_FORMATTER_ARGS
    if (envVal && envVal.length > 0) return parseFormatter(envVal)
    return userConfig.formatterArgs ?? []
  })()

  const resumeArg = rawAfter(args, "--resume")
  const resumeSameArg = rawAfter(args, "--resume-same-sid")
  const effectiveResumeArg = resumeSameArg ?? resumeArg

  const sessionIdArg = valueAfter(args, "--session-id")

  const wantListSessions = args.indexOf("--sessions") !== -1
  const sessionsQuery = valueAfter(args, "--sessions")

  const wantUsage = args.indexOf("--usage") !== -1
  const usagePeriod = valueAfter(args, "--usage")

  const dumpArg = rawAfter(args, "--dump")
  const dumpFormatArg = rawAfter(args, "--dump-format") ?? "md"
  const dumpPaths = args.includes("--dump-paths")

  const wantLogin = args.includes("--login")
  const wantLogout = args.includes("--logout")
  const wantAuthStatus = args.includes("--auth-status")
  const hostModeId = valueAfter(args, "--host-mode")

  // --tools "Read,Task,Grep" → allow-list; --no-tools → deny-all
  const cliToolFilter: CliToolFilter = (() => {
    if (args.includes("--no-tools")) return { kind: "deny-all" }
    const toolsVal = readFlagValue("--tools")
    if (toolsVal) {
      const tools = toolsVal
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
      return tools.length > 0 ? { kind: "allow-list", tools } : null
    }
    // No tool flag: the lead's policy from `--startup-profile`, else all.
    return profile !== undefined ? namePolicyFromTools(profile.tools) : null
  })()

  return {
    model,
    provider,
    endpoint,
    format,
    authType,
    apiKey,
    authHeader,
    proxyKey,
    proxyUpstream,
    proxySpeedup,
    proxyFlagForm,
    optionWarnings,
    apiKeyIgnored,
    providerModel,
    effortLevels,
    contextWindow,
    maxOutputTokens,
    cliCredentialName,
    wantListModels,
    wantListModelsLive,
    wantListProviders,
    listModelsProvider,
    printFormat,
    wantListFlags,
    wantListPlugins,
    wantListSpinners,
    wantJsonOutput,
    outputFormat,
    wantDiagnostics,
    debug,
    outputSchemaPath,
    strict,
    appendSystemPrompt,
    appendSystemPromptFile,
    temperature,
    schemaRetries,
    bare,
    inputFormat,
    spinnerName,
    showHeader,
    headerFormat,
    effort,
    effortSource,
    thinkingDisplay,
    speed,
    speedFast,
    serviceTier,
    cacheTtl,
    cacheTtlSource,
    cacheAnchor,
    thinkingHistory,
    cacheFlags: { cacheAnchor, thinkingHistory },
    systemPromptOverrides,
    formatterExplicitArg,
    formatterExtraArgs,
    resumeArg,
    resumeSameArg,
    effectiveResumeArg,
    sessionIdArg,
    wantListSessions,
    sessionsQuery,
    wantUsage,
    usagePeriod,
    dumpArg,
    dumpFormatArg,
    dumpPaths,
    wantLogin,
    wantLogout,
    wantAuthStatus,
    cliToolFilter,
    subagentUnclampedTools,
    hostModeId,
    startupProfile,
  }
}
