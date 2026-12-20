# CLI Proxy-Speedup Routing

The CLI provides four global flags and matching environment variables to route chat traffic through a delta proxy via the `generic-endpoint` provider plugin and the `openai-chat-delta` wire surface.

Source of truth files:

1. `src/cli/registry/global-flags.ts` and `src/cli/registry/env.ts` (flag and env metadata)
2. `src/cli/parse-argv.ts` (`readProxySpeedupFlags`, `proxySpeedupActive`, and option isolation)
3. `src/startup/provider-boot.ts` (`resolveStartupProviderState`, `publishGenericEndpointEnv`, credential-pin bypass)
4. `src/startup/session-env.ts` (`publishSessionEnv` guard)
5. `src/cli/registry/subagent-inheritance.ts` and `ma-sub-agents-plugin/lib/spawn-plan.ts` (sub-agent inheritance and env scrubbing)

## Flag and Env Resolution Flow

```text
     ┌──────────────────────────────────────────────────────────────────────────────────────────┐
     │ Inputs: --proxy-speedup-{endpoint,key,surface,upstream} + MINIMAL_AGENT_PROXY_SPEEDUP_*  │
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
 │ auth*      = normal flag > env > userConfig  │    │   normal --flag > env > userConfig           │
 │ proxyKey   = speedup key (X-Delta-Proxy-Key) │    │ providerModel/effortLevels: normal order     │
 │ proxyUpstream = speedup upstream URL         │    │ No speedup endpoint or key leaks into opts   │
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

All four flags belong to the `endpoint` global flag group (`value: "required"`). Both `--flag value` and `--flag=value` forms work directly and through `normalizeArgs`.

| CLI Flag | Environment Variable | Default When Active | Meaning |
| --- | --- | --- | --- |
| `--proxy-speedup-endpoint <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` | Required to activate | Delta proxy endpoint URL. |
| `--proxy-speedup-key <key>` | `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` | unset (no header) | Delta proxy key, sent as `X-Delta-Proxy-Key`. |
| `--proxy-speedup-upstream <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` | unset (the proxy default upstream) | Provider endpoint, sent as `X-Delta-Upstream`. |
| `--proxy-speedup-surface <id>` | `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` | `"openai-chat-delta"` | Wire surface id override. |

## Scanning and Validation (`readProxySpeedupFlags`)

`readProxySpeedupFlags` scans normalized `args` left to right and keeps the first occurrence of each flag (`??=`):

1. Stops immediately at `--` or `--host-mode` so passthrough arguments and host-mode plugin arguments cannot trigger proxy-speedup routing.
2. Skips `--prompt` and its operand, and skips value tokens belonging to other `FLAGS_WITH_VALUES` flags, so prompt text cannot spoof `--proxy-speedup-*`.
3. Trims whitespace and throws `CliFlagError("<flag> requires a value.")` when an operand is missing or blank.
4. For `--proxy-speedup-endpoint`, `--proxy-speedup-surface` and `--proxy-speedup-upstream`, rejects any value starting with `-`.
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
| `proxyKey` | `--proxy-speedup-key` > `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` > `undefined`. |
| `proxyUpstream` | `--proxy-speedup-upstream` > `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` > `undefined`. |
| `apiKey` | `--api-key` > `MINIMAL_AGENT_API_KEY` > `userConfig.apiKey` (the provider key, as when inactive). |
| `authType` | `--auth-type` > `MINIMAL_AGENT_AUTH_TYPE` > `userConfig.authType` (as when inactive). |
| `authHeader` | `--auth-header` > `MINIMAL_AGENT_AUTH_HEADER` > `userConfig.authHeader` (as when inactive). |
| `providerModel` | `--provider-model` > `MINIMAL_AGENT_PROVIDER_MODEL` (never `userConfig.providerModel`). |
| `effortLevels` | `--effort-levels` > `MINIMAL_AGENT_EFFORT_LEVELS` (never `userConfig.effortLevels`). |

## Auth and Config Isolation

A proxy-speedup request carries two separate credentials. The delta proxy checks its own key and forwards the provider credential to the upstream unchanged. It never forwards an `x-delta-*` header.

1. The proxy key goes only in `X-Delta-Proxy-Key`: `parseCliOptions` puts it in `proxyKey`, never in `apiKey`. The CLI publishes it as `MINIMAL_AGENT_PROXY_KEY`, and the `generic-endpoint` plugin adds the header. So the proxy key never goes in `Authorization` or in the `--auth-header` header.
2. The provider key never goes in `X-Delta-Proxy-Key`: `apiKey`, `authType` and `authHeader` use the normal sources (`--api-key`, `MINIMAL_AGENT_API_KEY`, `userConfig.apiKey`, and the same for the auth type and header). The plugin sends the provider header that the codec builds from them (`Authorization: Bearer <key>` by default).
3. The upstream goes in `X-Delta-Upstream`: the CLI publishes `proxyUpstream` as `MINIMAL_AGENT_PROXY_UPSTREAM`. With no upstream, the proxy uses its default upstream.
4. The plugin replaces the `X-Delta-Proxy-Key` value with `[REDACTED]` before it gives the headers to the debug sink.
5. No stale `userConfig` model or effort leakage: `userConfig.providerModel` and `userConfig.effortLevels` are skipped while active so saved config for another generic endpoint does not rewrite the wire model id or effort ladder for the delta proxy.
6. No `process.env` pollution on non-generic runs and no stale auth carryover: Both `publishGenericEndpointEnv` in `src/startup/provider-boot.ts` and `publishSessionEnv` in `src/startup/session-env.ts` write `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROXY_KEY`, `MINIMAL_AGENT_PROXY_UPSTREAM`, `MINIMAL_AGENT_PROVIDER_MODEL`, and `MINIMAL_AGENT_EFFORT_LEVELS` only when `selectedProviderId === "generic-endpoint"`. On `generic-endpoint` runs, both functions delete a stale `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROXY_KEY` or `MINIMAL_AGENT_PROXY_UPSTREAM` when its value is unset.

## Provider Boot and Credential-Pin Bypass

In `src/startup/provider-boot.ts`, `resolveStartupProviderState` handles `generic-endpoint` specifically:

1. Calls `publishGenericEndpointEnv(input.opts)` before plugin lookup and ad-hoc model registration (`plugin.registerAdHocModel?.(selectedModelBase)`), so the `generic-endpoint` plugin reads the active endpoint, format, auth, and effort levels while clearing any stale `MINIMAL_AGENT_API_KEY` or `MINIMAL_AGENT_AUTH_HEADER` when unset.
2. Bypasses stored credential-pin resolution (`resolveCredentialName` and `resolveTypedCredential`) whenever `selectedProviderId === "generic-endpoint"`. This prevents `--credential-name`, `userConfig.credentialName`, or a resumed session's `meta.credentialName` from failing auth or emitting a spurious `auth.resume-pin` warning when resuming or switching onto a delta proxy.
3. Passes `{ endpoint, format, authType, apiKey, authHeader }` directly into `resolveStartupAuth`.

## Sub-Agent Inheritance and Env Scrubbing

Sub-agent inheritance splits into two complementary layers:

1. **Startup profile exclusion (`src/cli/registry/subagent-inheritance.ts`):** `proxy-speedup-endpoint`, `proxy-speedup-key`, `proxy-speedup-upstream`, and `proxy-speedup-surface` are all marked `no(...)` in `SUBAGENT_INHERITANCE`. None of them are serialized to disk in `--startup-profile` JSON, keeping `proxy-speedup-key` out of profile files. When a lead runs on `generic-endpoint`, workers that stay on `generic-endpoint` inherit the resolved `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, and (when set) `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_PROXY_KEY` and `MINIMAL_AGENT_PROXY_UPSTREAM` through `process.env` (when `apiKey` is unset, `MINIMAL_AGENT_API_KEY` is deleted from `process.env`). A worker has no proxy-speedup flag, so proxy mode is not active in it. When its provider is `generic-endpoint` (from `--provider` or `MINIMAL_AGENT_PROVIDER`), `parseCliOptions` reads `proxyKey` and `proxyUpstream` from `MINIMAL_AGENT_PROXY_KEY` and `MINIMAL_AGENT_PROXY_UPSTREAM`, and `publishSessionEnv` keeps them. For any other provider, `parseCliOptions` does not read them.
2. **Cross-provider env scrubbing (`ma-sub-agents-plugin/lib/spawn-plan.ts`):** When `buildSpawnPlan` launches a worker pinned to any provider other than `generic-endpoint` (`provider.length > 0 && provider !== "generic-endpoint"`), it blanks all 13 keys in `GENERIC_ENDPOINT_SCRUB_ENV_KEYS` to `""` in the child environment overlay:

| Scrubbed Env Key Group | Keys Blanked to `""` for Non-Generic Workers |
| --- | --- |
| Generic endpoint | `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROVIDER_MODEL`, `MINIMAL_AGENT_EFFORT_LEVELS` |
| Proxy speedup | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT`, `MINIMAL_AGENT_PROXY_SPEEDUP_KEY`, `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE`, `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM`, `MINIMAL_AGENT_PROXY_KEY`, `MINIMAL_AGENT_PROXY_UPSTREAM` |

This ensures a lead connected through a delta proxy can spawn native-provider workers (for example `anthropic` or `openai`) without leaking proxy endpoints, surfaces, or secrets.

## Architectural Boundary: MVP vs Future Transport Overlay

The current implementation is a `generic-endpoint` routing MVP:

| Aspect | Current `generic-endpoint` MVP | Future Per-Provider Transport Overlay |
| --- | --- | --- |
| Effective `providerId` | Always `"generic-endpoint"`. | Preserves the native provider id (for example `openai`, `anthropic`). |
| Wire surface | Single configured surface (default `openai-chat-delta`). | Selected per provider transport for supported wire protocols. |
| Auth source | `X-Delta-Proxy-Key` from `proxy-speedup-key`, plus the generic-endpoint provider credential. | Native provider credentials plus optional proxy transport auth. |
| Model catalog and probes | Ad-hoc model registration via `generic-endpoint`. | Full native model catalog, capabilities, effort ladders, and quota probes. |

Because the MVP swaps the provider id to `generic-endpoint`, it delivers immediate delta-proxy speedup with minimal core coupling, while leaving native provider plugins untouched until a transport-overlay hook is introduced.
