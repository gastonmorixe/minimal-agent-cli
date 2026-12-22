/**
 * Publish the resolved session values into the environment for plugins.
 *
 * @module startup/session-env
 */

import { defaultBinDir } from "@minimal-agent/core/host/binaries"

/** Resolved values that {@link publishSessionEnv} writes. */
export interface SessionEnvValues {
  readonly model: string
  readonly providerId: string
  readonly credentialName?: string | undefined
  readonly endpoint?: string | undefined
  readonly format?: string | undefined
  readonly authType?: string | undefined
  readonly apiKey?: string | undefined
  readonly authHeader?: string | undefined
  readonly proxyKey?: string | undefined
  readonly proxyUpstream?: string | undefined
  readonly providerModel?: string | undefined
  readonly effortLevels?: readonly string[] | undefined
  readonly contextWindow?: number | undefined
  readonly maxOutputTokens?: number | undefined
  readonly sessionId: string
  readonly pid: number
  readonly version: string
  readonly agentName?: string | undefined
  readonly subagentUnclampedTools?: boolean | undefined
}

/**
 * Set `env[name]` to a non-empty value, else delete it. A stale value from an
 * earlier run must not reach the plugin.
 */
export function setOrDelete(env: NodeJS.ProcessEnv, name: string, value: string | undefined): void {
  if (value) {
    env[name] = value
  } else {
    delete env[name]
  }
}

/**
 * Write the `MINIMAL_AGENT_*` session values into `env`.
 *
 * Legacy readers use `process.env`, not `ctx.env`, so the host mirrors the
 * values here. An absent agent name clears `MINIMAL_AGENT_AGENT_NAME`, so the
 * `agent-identity` plugin emits nothing. `MINIMAL_AGENT_BIN_DIR` is always set,
 * so a provisioned binary resolves on a scripted `--prompt` run too.
 */
export function publishSessionEnv(env: NodeJS.ProcessEnv, v: SessionEnvValues): void {
  env.MINIMAL_AGENT_MODEL = v.model
  env.MINIMAL_AGENT_PROVIDER = v.providerId
  if (v.credentialName) {
    env.MINIMAL_AGENT_CREDENTIAL_NAME = v.credentialName
  } else {
    delete env.MINIMAL_AGENT_CREDENTIAL_NAME
  }
  if (v.providerId === "generic-endpoint") {
    if (v.endpoint) env.MINIMAL_AGENT_ENDPOINT = v.endpoint
    if (v.format) env.MINIMAL_AGENT_FORMAT = v.format
    if (v.authType) env.MINIMAL_AGENT_AUTH_TYPE = v.authType
    if (v.apiKey) {
      env.MINIMAL_AGENT_API_KEY = v.apiKey
    } else {
      delete env.MINIMAL_AGENT_API_KEY
    }
    if (v.authHeader) {
      env.MINIMAL_AGENT_AUTH_HEADER = v.authHeader
    } else {
      delete env.MINIMAL_AGENT_AUTH_HEADER
    }
    setOrDelete(env, "MINIMAL_AGENT_PROXY_KEY", v.proxyKey)
    setOrDelete(env, "MINIMAL_AGENT_PROXY_UPSTREAM", v.proxyUpstream)
    if (v.providerModel) env.MINIMAL_AGENT_PROVIDER_MODEL = v.providerModel
    if (v.effortLevels && v.effortLevels.length > 0) {
      env.MINIMAL_AGENT_EFFORT_LEVELS = v.effortLevels.join(",")
    }
    if (v.contextWindow !== undefined) {
      env.MINIMAL_AGENT_CONTEXT_WINDOW = String(v.contextWindow)
    }
    if (v.maxOutputTokens !== undefined) {
      env.MINIMAL_AGENT_MAX_OUTPUT_TOKENS = String(v.maxOutputTokens)
    }
  }
  env.MINIMAL_AGENT_SESSION_ID = v.sessionId
  env.MINIMAL_AGENT_PID = String(v.pid)
  env.MINIMAL_AGENT_VERSION = v.version
  if (v.agentName) {
    env.MINIMAL_AGENT_AGENT_NAME = v.agentName
  } else {
    delete env.MINIMAL_AGENT_AGENT_NAME
  }
  if (v.subagentUnclampedTools !== undefined) {
    env.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS = v.subagentUnclampedTools ? "1" : "0"
  }
  env.MINIMAL_AGENT_BIN_DIR = defaultBinDir()
}
