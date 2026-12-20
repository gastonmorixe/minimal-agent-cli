# CLI Proxy-Speedup Routing

The CLI provides three global flags and matching environment variables to route chat traffic through a delta proxy via the `generic-endpoint` provider plugin and the `openai-chat-delta` wire surface.

Source of truth files:

1. `src/cli/registry/global-flags.ts` and `src/cli/registry/env.ts` (flag and env metadata)
2. `src/cli/parse-argv.ts` (`readProxySpeedupFlags`, `proxySpeedupActive`, and option isolation)
3. `src/startup/provider-boot.ts` (`resolveStartupProviderState`, `publishGenericEndpointEnv`, credential-pin bypass)
4. `src/startup/session-env.ts` (`publishSessionEnv` guard)
5. `src/cli/registry/subagent-inheritance.ts` and `ma-sub-agents-plugin/lib/spawn-plan.ts` (sub-agent inheritance and env scrubbing)

## Flag and Env Resolution Flow

```text
     ┌──────────────────────────────────────────────────────────────────────────────────────────┐
     │ Inputs: --proxy-speedup-{endpoint,key,surface} + MINIMAL_AGENT_PROXY_SPEEDUP_*           │
     │         plus --provider, --model, and generic-endpoint flags / env / userConfig          │
     └──────────────────────────────────────────────────────────────────────────────────────────┘
                                                   |
                                                   v
     ┌──────────────────────────────────────────────────────────────────────────────────────────┐
     │ readProxySpeedupFlags(args) in src/cli/parse-argv.ts                                     │
     │ Stops at '--' or '--host-mode', skips '--prompt' value, validates operands               │
     └──────────────────────────────────────────────────────────────────────────────────────────┘
                                                   |
                                                   v
     ┌──────────────────────────────────────────────────────────────────────────────────────────┐
     │ proxySpeedupActive gate:                                                                 │
     │   cliProxySpeedupEndpoint !== undefined                                                  │
     │   OR (envProxySpeedupEndpoint !== undefined && selection['--provider'] === undefined)    │
     └──────────────────────────────────────────────────────────────────────────────────────────┘
                                                   │
                         ┌─────────────────────────┴─────────────────────────┐
                         |                                                   |
                         v true                                              v false
 ┌──────────────────────────────────────────────┐    ┌──────────────────────────────────────────────┐
 │ Active: route to delta proxy                 │    │ Inactive: normal provider or env opt-out     │
 │ provider   = 'generic-endpoint'              │    │ provider = selection['--provider']           │
 │ endpoint   = cli or env speedup endpoint     │    │   (explicit --provider opts out of env)      │
 │ format     = surface or 'openai-chat-delta'  │    │ endpoint/format/authType/apiKey/authHeader:  │
 │ authType   = key ? 'bearer' : 'none'         │    │   normal --flag > env > userConfig           │
 │ apiKey     = speedup key only (isolated)     │    │ providerModel/effortLevels: normal order     │
 │ authHeader = undefined                       │    │ No speedup endpoint or key leaks into opts   │
 │ providerModel/effortLevels: no userConfig    │    │                                              │
 └──────────────────────────────────────────────┘    └──────────────────────────────────────────────┘
                         |                                                   |
                         v                                                   v
 ┌──────────────────────────────────────────────┐    ┌──────────────────────────────────────────────┐
 │ resolveStartupProviderState:                 │    │ resolveStartupProviderState:                 │
 │   publishGenericEndpointEnv(opts)            │    │   standard provider & credential pin         │
 │   skip credential-pin resolution             │    │   skip publishGenericEndpointEnv (unless GE) │
 │   publishSessionEnv writes generic env       │    │   publishSessionEnv skips generic (unless GE)│
 └──────────────────────────────────────────────┘    └──────────────────────────────────────────────┘
```

## CLI Flags and Environment Variables

All three flags belong to the `endpoint` global flag group (`value: "required"`). Both `--flag value` and `--flag=value` forms work directly and through `normalizeArgs`.

| CLI Flag | Environment Variable | Default When Active | Meaning |
| --- | --- | --- | --- |
| `--proxy-speedup-endpoint <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` | Required to activate | Delta proxy endpoint URL. |
| `--proxy-speedup-key <key>` | `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` | unset (`authType: "none"`) | Delta proxy API key or bearer token. |
| `--proxy-speedup-surface <id>` | `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` | `"openai-chat-delta"` | Wire surface id override. |

## Scanning and Validation (`readProxySpeedupFlags`)

`readProxySpeedupFlags` scans normalized `args` left to right and keeps the first occurrence of each flag (`??=`):

1. Stops immediately at `--` or `--host-mode` so passthrough arguments and host-mode plugin arguments cannot trigger proxy-speedup routing.
2. Skips `--prompt` and its operand, and skips value tokens belonging to other `FLAGS_WITH_VALUES` flags, so prompt text cannot spoof `--proxy-speedup-*`.
3. Trims whitespace and throws `CliFlagError("<flag> requires a value.")` when an operand is missing or blank.
4. For `--proxy-speedup-endpoint` and `--proxy-speedup-surface`, rejects any value starting with `-`.
5. For `--proxy-speedup-key`, allows secrets that begin with a single `-` (for example `-dash-secret`), while rejecting `--`, any `--*` token, and known flags in `FLAGS_WITH_VALUES` or `FLAGS_NO_VALUE` (such as `-h` or `-`, while `normalizeArgs` rewrites short flags like `-m` to `--model` before parsing).

## Precedence Rules and the `proxySpeedupActive` Gate

In `parseCliOptions`, activation is controlled by one boolean:

```ts
const proxySpeedupActive =
  cliProxySpeedupEndpoint !== undefined ||
  (envProxySpeedupEndpoint !== undefined && selection["--provider"] === undefined)
```

This creates two distinct operating modes:

1. **CLI flag forces proxy-speedup:** Passing `--proxy-speedup-endpoint` always sets `proxySpeedupActive = true` and `provider = "generic-endpoint"`. It overrides `--provider`, `--endpoint`, `--format`, `--surface`, env vars, and `userConfig`.
2. **Env-only allows explicit CLI `--provider` opt-out:** When only `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` is set in the environment, proxy-speedup is active by default (outranking `MINIMAL_AGENT_PROVIDER` and `userConfig.provider`). Passing an explicit CLI `--provider <id>` sets `proxySpeedupActive = false`. Resolution falls back to the normal provider path with zero proxy-speedup endpoint, surface, or key leaked into `CliOptions` or `process.env`.

When `proxySpeedupActive` is `true`, option resolution follows this precedence table:

| Resolved `CliOptions` Field | Resolution Order When `proxySpeedupActive` Is True |
| --- | --- |
| `provider` | Always `"generic-endpoint"`. |
| `endpoint` | `--proxy-speedup-endpoint` > `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT`. |
| `format` | `--proxy-speedup-surface` > `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` > `"openai-chat-delta"`. |
| `apiKey` | `--proxy-speedup-key` > `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` > `undefined`. |
| `authType` | `"bearer"` when `apiKey` is defined, else `"none"`. |
| `authHeader` | Always `undefined`. |
| `providerModel` | `--provider-model` > `MINIMAL_AGENT_PROVIDER_MODEL` (never `userConfig.providerModel`). |
| `effortLevels` | `--effort-levels` > `MINIMAL_AGENT_EFFORT_LEVELS` (never `userConfig.effortLevels`). |

## Auth and Config Isolation

Proxy-speedup deliberately isolates its credentials and endpoint metadata from unrelated generic-endpoint settings:

1. No key leakage: When `proxySpeedupActive` is `true` and neither `--proxy-speedup-key` nor `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` is set, `apiKey` is `undefined` and `authType` is `"none"`. Values from `--api-key`, `MINIMAL_AGENT_API_KEY`, and `userConfig.apiKey` are never sent to the delta proxy.
2. No header or auth-type leakage: `--auth-type`, `MINIMAL_AGENT_AUTH_TYPE`, `userConfig.authType`, `--auth-header`, `MINIMAL_AGENT_AUTH_HEADER`, and `userConfig.authHeader` are ignored while active. A proxy-speedup key always maps to `authType: "bearer"`.
3. No stale `userConfig` model or effort leakage: `userConfig.providerModel` and `userConfig.effortLevels` are skipped while active so saved config for another generic endpoint does not rewrite the wire model id or effort ladder for the delta proxy.
4. No `process.env` pollution on non-generic runs and no stale auth carryover: Both `publishGenericEndpointEnv` in `src/startup/provider-boot.ts` and `publishSessionEnv` in `src/startup/session-env.ts` write `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROVIDER_MODEL`, and `MINIMAL_AGENT_EFFORT_LEVELS` only when `selectedProviderId === "generic-endpoint"`. On `generic-endpoint` runs, both functions explicitly delete stale `MINIMAL_AGENT_API_KEY` from `env` when `apiKey` is unset, and delete stale `MINIMAL_AGENT_AUTH_HEADER` when `authHeader` is unset (always true under proxy-speedup).

## Provider Boot and Credential-Pin Bypass

In `src/startup/provider-boot.ts`, `resolveStartupProviderState` handles `generic-endpoint` specifically:

1. Calls `publishGenericEndpointEnv(input.opts)` before plugin lookup and ad-hoc model registration (`plugin.registerAdHocModel?.(selectedModelBase)`), so the `generic-endpoint` plugin reads the active endpoint, format, auth, and effort levels while clearing any stale `MINIMAL_AGENT_API_KEY` or `MINIMAL_AGENT_AUTH_HEADER` when unset.
2. Bypasses stored credential-pin resolution (`resolveCredentialName` and `resolveTypedCredential`) whenever `selectedProviderId === "generic-endpoint"`. This prevents `--credential-name`, `userConfig.credentialName`, or a resumed session's `meta.credentialName` from failing auth or emitting a spurious `auth.resume-pin` warning when resuming or switching onto a delta proxy.
3. Passes `{ endpoint, format, authType, apiKey, authHeader }` directly into `resolveStartupAuth`.

## Sub-Agent Inheritance and Env Scrubbing

Sub-agent inheritance splits into two complementary layers:

1. **Startup profile exclusion (`src/cli/registry/subagent-inheritance.ts`):** `proxy-speedup-endpoint`, `proxy-speedup-key`, and `proxy-speedup-surface` are all marked `no(...)` in `SUBAGENT_INHERITANCE`. None of them are serialized to disk in `--startup-profile` JSON, keeping `proxy-speedup-key` out of profile files. When a lead runs on `generic-endpoint`, workers that stay on `generic-endpoint` inherit the resolved `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, and (when set) `MINIMAL_AGENT_API_KEY` through `process.env` (when `apiKey` is unset, `MINIMAL_AGENT_API_KEY` is deleted from `process.env`).
2. **Cross-provider env scrubbing (`ma-sub-agents-plugin/lib/spawn-plan.ts`):** When `buildSpawnPlan` launches a worker pinned to any provider other than `generic-endpoint` (`provider.length > 0 && provider !== "generic-endpoint"`), it blanks all 10 keys in `GENERIC_ENDPOINT_SCRUB_ENV_KEYS` to `""` in the child environment overlay:

| Scrubbed Env Key Group | Keys Blanked to `""` for Non-Generic Workers |
| --- | --- |
| Generic endpoint | `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROVIDER_MODEL`, `MINIMAL_AGENT_EFFORT_LEVELS` |
| Proxy speedup | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT`, `MINIMAL_AGENT_PROXY_SPEEDUP_KEY`, `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` |

This ensures a lead connected through a delta proxy can spawn native-provider workers (for example `anthropic` or `openai`) without leaking proxy endpoints, surfaces, or secrets.

## Architectural Boundary: MVP vs Future Transport Overlay

The current implementation is a `generic-endpoint` routing MVP:

| Aspect | Current `generic-endpoint` MVP | Future Per-Provider Transport Overlay |
| --- | --- | --- |
| Effective `providerId` | Always `"generic-endpoint"`. | Preserves the native provider id (for example `openai`, `anthropic`). |
| Wire surface | Single configured surface (default `openai-chat-delta`). | Selected per provider transport for supported wire protocols. |
| Auth source | Isolated `proxy-speedup-key` (`bearer` or `none`). | Native provider credentials plus optional proxy transport auth. |
| Model catalog and probes | Ad-hoc model registration via `generic-endpoint`. | Full native model catalog, capabilities, effort ladders, and quota probes. |

Because the MVP swaps the provider id to `generic-endpoint`, it delivers immediate delta-proxy speedup with minimal core coupling, while leaving native provider plugins untouched until a transport-overlay hook is introduced.
