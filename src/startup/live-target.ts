/**
 * What the CLI does when the live target of its ONE session changes (the
 * TUI and host mode: one session for each process). The core does the
 * change itself (`AgentCore.switchTarget`, `setModel`, `setEffort`). This
 * module only follows it, from one place, so no front end does it by hand:
 *
 * - `process.env` gets the new model, provider, credential and effort. The
 *   footer and plugins that read the env see the live values, and a
 *   sub-agent that starts later gets them.
 * - The loader gets the live target, for `ctx.queryTarget()`.
 * - The plugin bus gets one `target.didSwitch` event with `from` and `to`.
 *
 * A host with more sessions in one process (the web host) must not use this
 * module: these values are for the process, not for one session.
 *
 * @module host/startup/live-target
 */

import { findProviderPlugin } from "@minimal-agent/core/host/provider-plugin"
import { primeProviderSessionInfo } from "@minimal-agent/core/host/provider-session"
import type { LlmForkApi } from "@minimal-agent/core/plugin-api/types/host-capabilities"
import type { TargetSnapshot } from "@minimal-agent/core/plugin-api/types/plugin"
import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"

import { modelDefaultEffort, modelHidesReasoning } from "./provider-presentation.ts"

/** Plugin bus event sent after each change of the live target. */
export const TARGET_DID_SWITCH = "target.didSwitch"

/** Payload of {@link TARGET_DID_SWITCH}. No token and no secret. */
export interface TargetDidSwitchPayload {
  readonly from: TargetSnapshot
  readonly to: TargetSnapshot
}

/** The part of the live core this module uses. */
export type LiveTargetCore = Pick<AgentCore, "getTarget" | "onTargetChange">

/** The part of the plugin loader this module uses. `bus` is absent on a loader with no event bus. */
export interface LiveTargetLoader {
  targetSource?: (() => TargetSnapshot | undefined) | undefined
  bus?(): { emit(event: string, payload: unknown): unknown }
}

/** Options for {@link followLiveTarget}. */
export interface FollowLiveTargetOptions {
  /** The plugin loader, or `null` when plugins are disabled. */
  loader: LiveTargetLoader | null
  /** The env to write. Default: `process.env`. */
  env?: NodeJS.ProcessEnv
  /** Whether a model hides reasoning (then the effort var is removed). Default: the registry. */
  hidesReasoning?: (model: string) => boolean
}

const set = (env: NodeJS.ProcessEnv, key: string, value: string | undefined): void => {
  if (value === undefined || value === "") delete env[key]
  else env[key] = value
}

/**
 * Write the target into the env. The effort var keeps the boot rule
 * (`publishResolvedRequestEnv`): removed for a model that hides reasoning,
 * else the level, or the model's own default effort ("medium" when the
 * registry has no default).
 */
export function publishTargetEnv(
  env: NodeJS.ProcessEnv,
  target: TargetSnapshot,
  hidesReasoning: (model: string) => boolean = modelHidesReasoning,
): void {
  set(env, "MINIMAL_AGENT_MODEL", target.model)
  set(env, "MINIMAL_AGENT_PROVIDER", target.providerId)
  set(env, "MINIMAL_AGENT_CREDENTIAL_NAME", target.credentialName)
  set(
    env,
    "MINIMAL_AGENT_EFFORT",
    hidesReasoning(target.model)
      ? undefined
      : (target.effort ?? modelDefaultEffort(target.model, target.providerId)),
  )
}

/**
 * Follow the live target of `core` from now on. Sets the loader's target
 * source at once. Returns the function that stops it.
 */
export function followLiveTarget(core: LiveTargetCore, opts: FollowLiveTargetOptions): () => void {
  const env = opts.env ?? process.env
  const { loader } = opts
  if (loader) loader.targetSource = () => core.getTarget()
  return core.onTargetChange(({ from, to }) => {
    publishTargetEnv(env, to, opts.hidesReasoning)
    // Select the quota cache before synchronous listeners read the new target.
    if (
      to.providerId &&
      (to.providerId !== from.providerId || to.credentialName !== from.credentialName) &&
      findProviderPlugin(to.providerId)?.primeSessionInfo
    ) {
      void primeProviderSessionInfo(to.model, {
        providerId: to.providerId,
        ...(to.credentialName !== undefined ? { credentialName: to.credentialName } : {}),
      })
        .then(() => {
          loader?.bus?.().emit("quota.headersReceived", { rateLimits: new Map() })
        })
        .catch(() => {})
    }
    loader?.bus?.().emit(TARGET_DID_SWITCH, { from, to })
  })
}

/** A getter for the host option `liveFork` (`llm:fork`), and the call that binds it. */
export interface LiveForkSlot {
  /** The value for `hostOptions.liveFork`. Gives `undefined` until `bind`. */
  readonly get: () => LlmForkApi | undefined
  /** Bind the getter to the fork port of the live core. */
  bind(core: Pick<AgentCore, "liveForkPort">): void
}

/**
 * Make an unbound fork slot. The plugin loader loads before the CLI builds
 * its session, so the host option `liveFork` must be a lazy getter. Before
 * `bind`, a plugin fork gets kind `unavailable`.
 *
 * @returns The slot.
 */
export function liveForkSlot(): LiveForkSlot {
  let core: Pick<AgentCore, "liveForkPort"> | undefined
  return {
    get: () => core?.liveForkPort(),
    bind(next) {
      core = next
    },
  }
}
