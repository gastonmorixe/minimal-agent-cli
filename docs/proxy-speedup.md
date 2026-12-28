# CLI Proxy-Speedup Routing

The CLI provides four global flags and matching environment variables to route chat traffic through a delta proxy. There are two forms:

1. **Native form:** `--proxy-speedup-endpoint` with `--provider <id>`. The provider stays, with its stored credential, model catalog and headers. Core sends its Chat Completions requests through the proxy.
2. **Generic form:** the endpoint with no `--provider` (or with `--provider generic-endpoint`). The `generic-endpoint` provider plugin sends the requests on the `openai-chat-delta` wire surface.

Source of truth files:

1. `src/cli/registry/endpoint-flags.ts` and `src/cli/registry/env.ts` (flag and env metadata)
2. `src/cli/parse-argv.ts` (`readProxySpeedupFlags`, the native and generic forms, and option isolation)
3. `src/startup/provider-boot.ts` (`resolveStartupProviderState`, `checkNativeProxySpeedup`, `publishGenericEndpointEnv`, credential-pin bypass)
4. `src/startup/session-env.ts` (`publishSessionEnv` guard)
5. `src/startup/startup-rows.ts` (the `proxy` banner row)
6. `src/cli/redact-argv.ts` (cuts the keys, the URL secrets and the prompt text from the saved argv)
7. `@minimal-agent/core/plugin-api/llm/delta-proxy` (the shared protocol and the `ProxySpeedupConfig` type)
8. `src/cli/registry/subagent-inheritance.ts` and `ma-sub-agents-plugin/lib/spawn-plan.ts` (sub-agent inheritance and env scrubbing)

## Resolution Matrix

| `--provider` | `--proxy-speedup-endpoint` | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` | Provider of the run | Form |
| --- | --- | --- | --- | --- |
| native id | set | any (the flag wins) | the native id | Native |
| absent | set | any (the flag wins) | `generic-endpoint` | Generic |
| `generic-endpoint` | set | any (the flag wins) | `generic-endpoint` | Generic |
| any id | absent | set | the `--provider` id | No proxy (opt-out) |
| absent | absent | set | `generic-endpoint` | Generic |

## CLI Flags and Environment Variables

All four flags belong to the `endpoint` global flag group (`value: "required"`). Both `--flag value` and `--flag=value` forms work directly and through `normalizeArgs`.

| CLI Flag | Environment Variable | Default When Active | Meaning |
| --- | --- | --- | --- |
| `--proxy-speedup-endpoint <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` | Required to activate | Delta proxy endpoint URL, with no `/v1` at the end. The path `/v1/delta/chat/completions` is added. |
| `--proxy-speedup-key <key>` | `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` | unset (no header) | Delta proxy key, sent as `X-Delta-Proxy-Key`. |
| `--proxy-speedup-upstream <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` (generic form only) | Native form: the request URL of the provider. Generic form: unset (the proxy default upstream) | Provider endpoint, sent as `X-Delta-Upstream`. |
| `--proxy-speedup-surface <id>` | `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` | `"openai-chat-delta"` | Wire surface id override. The native form accepts only the default. |

## Scanning and Validation (`readProxySpeedupFlags`)

`readProxySpeedupFlags` scans normalized `args` left to right and keeps the first occurrence of each flag (`??=`):

1. Stops immediately at `--` or `--host-mode` so passthrough arguments and host-mode plugin arguments cannot trigger proxy-speedup routing.
2. Skips `--prompt` and its operand, and skips value tokens belonging to other `FLAGS_WITH_VALUES` flags, so prompt text cannot spoof `--proxy-speedup-*`.
3. Trims whitespace and throws `CliFlagError("<flag> requires a value.")` when an operand is missing or blank.
4. For `--proxy-speedup-endpoint`, `--proxy-speedup-surface` and `--proxy-speedup-upstream`, rejects any value starting with `-`.
5. For `--proxy-speedup-key`, allows secrets that begin with a single `-` (for example `-dash-secret`), while rejecting `--`, any `--*` token, and known flags in `FLAGS_WITH_VALUES` or `FLAGS_NO_VALUE` (such as `-h` or `-`, while `normalizeArgs` rewrites short flags like `-m` to `--model` before parsing).

## Native Form

`parseCliOptions` keeps `provider` and `cliCredentialName`, and puts the proxy settings in `CliOptions.proxySpeedup` (`endpoint`, `key`, `upstream`, `surface`). The key and the surface can come from the env. The upstream comes only from the flag. `endpoint`, `format`, `proxyKey` and `proxyUpstream` do not get the proxy values.

1. **Startup checks:** `resolveStartupProviderState` stops the start for an endpoint that is not an `http(s)` URL, an endpoint with plain `http://` on a host that is not loopback, a custom surface, or a model whose surface is not `openai-chat-completions`.
2. **Credential:** the stored credential is resolved as in a run with no proxy (`--credential-name`, then the config, then the resumed session). An OAuth refresh still works. `--api-key`, `MINIMAL_AGENT_API_KEY` and `apiKey` of the config file have no effect on a native provider, with or without the proxy. In the native form, the CLI writes one warning line on stderr for each of them that is set, without the value. If `--api-key` is set and there is no stored credential, the start fails, and the error says: `To use --api-key with the delta proxy, remove --provider.`
3. **Upstream:** with no `--proxy-speedup-upstream`, core sends the request URL of the provider as `X-Delta-Upstream`. So the credential does not go to the default upstream of the proxy. The CLI ignores `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` here and writes one warning line on stderr, without the value: the variable can be left from a run with a different provider, and the credential would go there.
4. **Target switch:** `/model`, `/provider` and a host-mode switch to a model with a different surface give an error, and the target does not change.
5. **Banner:** the `proxy` row shows the endpoint and the upstream (`auto` with no override), with no userinfo, query or fragment. It never shows the key.
6. **Direct requests:** quota probes, OAuth calls, compaction (`/compact` and the automatic compaction), and each plugin `llm.complete()` or `llm.request()` call (for example a title) go directly to the provider. A live fork uses the proxy, with its own session id and the full history.
7. **Resume:** the session does not save the proxy settings. Give `--provider <id>` and the proxy flags again. `--resume` with the endpoint and no `--provider` uses the generic form. The resume hint at exit says that the flags are necessary again when `--proxy-speedup-endpoint` was a flag of the run.
8. **Sub-agents:** a worker does not get the proxy settings. It calls its provider directly.
9. **Host mode:** put the proxy flags before `--host-mode <id>`. The args after it go to the host mode, so a proxy flag there does not turn on the proxy.
10. **Old proxy:** delta proxy 0.2.3 and older forwards only `Authorization`. A provider that needs another header then fails, for example `opencode-go` with 400 `MissingSessionID`. When the proxy relays a 400 or 401 of the upstream and the error has no hint of its own, the CLI adds one line that says that the proxy is possibly 0.2.3 or older (`src/ui/turn-error.ts`). The cause can also be a wrong credential or a bad request. A context length error that the provider plugin recognizes does not get the line. The JSON events and ACP do not have it. Upgrade the proxy first, then the CLI. For a rollback, do the CLI first, then the proxy.
11. **Plain http:** the request carries the provider credential, so the endpoint must use `https://`. Plain `http://` is permitted only for `localhost`, `*.localhost`, 127.0.0.0/8 and `[::1]`. For a remote proxy with no https, use a local tunnel and give the `http://localhost:<port>` URL. Core does the same check before each request, and an SDK caller gets the permanent error `delta_proxy.bad_endpoint`. Nothing is sent.

Known limits of the native form:

1. The upstream URL can still use plain `http://`. The generic form does not check the endpoint for plain `http://`.
2. An older proxy that does not mark a 401 of the provider: the CLI shows a proxy key failure, and an expired OAuth token is not refreshed. Upgrade the proxy.
3. If a provider plugin leaves an open reply with no read and no cancel, the next turns send the full history until the proxy closes that reply. The result is correct, but there is no speedup. No first-party Chat Completions plugin was found that does this.

The session record saves the process argv. In each run, the CLI changes these values before it saves the argv:

1. `--proxy-speedup-key` and `--api-key`: the value becomes `[REDACTED]`.
2. `--endpoint`, `--proxy-speedup-endpoint` and `--proxy-speedup-upstream`: the userinfo, query and fragment are cut. A value that has one of them and is not a valid `http(s)` URL becomes `[REDACTED]`.

## Generic Form: Precedence Rules

The generic form is active when the run is not in the native form, and one of these is true:

1. `--proxy-speedup-endpoint` is set. It overrides `--endpoint`, `--format`, `--surface`, env vars, and `userConfig`.
2. Only `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` is set, with no `--provider`. It outranks `MINIMAL_AGENT_PROVIDER` and `userConfig.provider`. An explicit `--provider <id>` is an opt-out: the run uses the normal provider path, and no proxy value goes to `CliOptions` or `process.env`.

Option resolution then follows this precedence table:

| Resolved `CliOptions` Field | Resolution Order in the Generic Form |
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

## Generic Form: Auth and Config Isolation

A proxy-speedup request carries two separate credentials. The delta proxy checks its own key and forwards the provider credential to the upstream unchanged. It never forwards an `x-delta-*` header.

1. The proxy key goes only in `X-Delta-Proxy-Key`: `parseCliOptions` puts it in `proxyKey`, never in `apiKey`. The CLI publishes it as `MINIMAL_AGENT_PROXY_KEY`, and the `generic-endpoint` plugin adds the header. So the proxy key never goes in `Authorization` or in the `--auth-header` header.
2. The provider key never goes in `X-Delta-Proxy-Key`: `apiKey`, `authType` and `authHeader` use the normal sources (`--api-key`, `MINIMAL_AGENT_API_KEY`, `userConfig.apiKey`, and the same for the auth type and header). The plugin sends the provider header that the codec builds from them (`Authorization: Bearer <key>` by default).
3. The upstream goes in `X-Delta-Upstream`: the CLI publishes `proxyUpstream` as `MINIMAL_AGENT_PROXY_UPSTREAM`. With no upstream, the proxy uses its default upstream.
4. The plugin replaces the `X-Delta-Proxy-Key` value with `[REDACTED]` before it gives the headers to the debug sink.
5. No stale `userConfig` model or effort leakage: `userConfig.providerModel` and `userConfig.effortLevels` are skipped while active so saved config for another generic endpoint does not rewrite the wire model id or effort ladder for the delta proxy.
6. No `process.env` pollution on non-generic runs and no stale auth carryover: Both `publishGenericEndpointEnv` in `src/startup/provider-boot.ts` and `publishSessionEnv` in `src/startup/session-env.ts` write `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROXY_KEY`, `MINIMAL_AGENT_PROXY_UPSTREAM`, `MINIMAL_AGENT_PROVIDER_MODEL`, and `MINIMAL_AGENT_EFFORT_LEVELS` only when `selectedProviderId === "generic-endpoint"`. On `generic-endpoint` runs, both functions delete a stale `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROXY_KEY` or `MINIMAL_AGENT_PROXY_UPSTREAM` when its value is unset.

## Generic Form: Provider Boot and Credential-Pin Bypass

In `src/startup/provider-boot.ts`, `resolveStartupProviderState` handles `generic-endpoint` specifically:

1. Calls `publishGenericEndpointEnv(input.opts)` before plugin lookup and ad-hoc model registration (`plugin.registerAdHocModel?.(selectedModelBase)`), so the `generic-endpoint` plugin reads the active endpoint, format, auth, and effort levels while clearing any stale `MINIMAL_AGENT_API_KEY` or `MINIMAL_AGENT_AUTH_HEADER` when unset.
2. Bypasses stored credential-pin resolution (`resolveCredentialName` and `resolveTypedCredential`) whenever `selectedProviderId === "generic-endpoint"`. This prevents `--credential-name`, `userConfig.credentialName`, or a resumed session's `meta.credentialName` from failing auth or emitting a spurious `auth.resume-pin` warning when resuming or switching onto a delta proxy.
3. Passes `{ endpoint, format, authType, apiKey, authHeader }` directly into `resolveStartupAuth`.

## Sub-Agent Inheritance and Env Scrubbing

Sub-agent inheritance splits into two complementary layers:

1. **Startup profile exclusion (`src/cli/registry/subagent-inheritance.ts`):** `proxy-speedup-endpoint`, `proxy-speedup-key`, `proxy-speedup-upstream`, and `proxy-speedup-surface` are all marked `no(...)` in `SUBAGENT_INHERITANCE`. None of them are serialized to disk in `--startup-profile` JSON, keeping `proxy-speedup-key` out of profile files. When a lead runs on `generic-endpoint`, workers that stay on `generic-endpoint` inherit the resolved `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_AUTH_TYPE`, and (when set) `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_PROXY_KEY` and `MINIMAL_AGENT_PROXY_UPSTREAM` through `process.env` (when `apiKey` is unset, `MINIMAL_AGENT_API_KEY` is deleted from `process.env`). A worker has no proxy-speedup flag, so proxy mode is not active in it. When its provider is `generic-endpoint` (from `--provider` or `MINIMAL_AGENT_PROVIDER`), `parseCliOptions` reads `proxyKey` and `proxyUpstream` from `MINIMAL_AGENT_PROXY_KEY` and `MINIMAL_AGENT_PROXY_UPSTREAM`, and `publishSessionEnv` keeps them. For any other provider, `parseCliOptions` does not read them.
2. **Cross-provider env scrubbing (`ma-sub-agents-plugin/lib/spawn-plan.ts`):** When `buildSpawnPlan` launches a worker pinned to any provider other than `generic-endpoint` (`provider.length > 0 && provider !== "generic-endpoint"`), it blanks all 15 keys in `GENERIC_ENDPOINT_SCRUB_ENV_KEYS` to `""` in the child environment overlay:

| Scrubbed Env Key Group | Keys Blanked to `""` for Non-Generic Workers |
| --- | --- |
| Generic endpoint | `MINIMAL_AGENT_ENDPOINT`, `MINIMAL_AGENT_FORMAT`, `MINIMAL_AGENT_API_KEY`, `MINIMAL_AGENT_AUTH_TYPE`, `MINIMAL_AGENT_AUTH_HEADER`, `MINIMAL_AGENT_PROVIDER_MODEL`, `MINIMAL_AGENT_EFFORT_LEVELS`, `MINIMAL_AGENT_CONTEXT_WINDOW`, `MINIMAL_AGENT_MAX_OUTPUT_TOKENS` |
| Proxy speedup | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT`, `MINIMAL_AGENT_PROXY_SPEEDUP_KEY`, `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE`, `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM`, `MINIMAL_AGENT_PROXY_KEY`, `MINIMAL_AGENT_PROXY_UPSTREAM` |

This ensures a lead connected through a delta proxy can spawn native-provider workers (for example `anthropic` or `openai`) without leaking proxy endpoints, surfaces, or secrets.
