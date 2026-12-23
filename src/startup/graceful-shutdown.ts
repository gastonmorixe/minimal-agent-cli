/**
 * Bounded CLI shutdown coordinator: runs `PluginLoader.dispose()` and
 * `terminateAllChildrenGraceful()` on normal exit (`main()` `finally`) and on
 * `SIGTERM`/`SIGHUP` via a bounded {@link registerExitGuard}.
 *
 * @module startup/graceful-shutdown
 */

import {
  DEFAULT_TERMINATE_GRACE_MS,
  type PluginLoader,
  terminateAllChildrenGraceful,
} from "@minimal-agent/core/host-kit/plugin-loader"
import { registerExitGuard } from "../editor/signal-exit.ts"

/** Minimal loader surface needed by {@link createShutdownCoordinator}. */
export type DisposableLoader = Pick<PluginLoader, "dispose">

/** Minimal lifecycle hook emitter for bounded `agent.willStop` signaling. */
export interface ShutdownLifecycleHook {
  sessionEnd?: (payload: { sid: string; cwd?: string; model?: string }) => void
}

/** Injectable dependencies for {@link createShutdownCoordinator}. */
export interface ShutdownCoordinatorDeps {
  readonly terminateChildren?: (graceMs?: number) => Promise<void>
  readonly graceMs?: number
  readonly registerGuard?: typeof registerExitGuard
}

/** Coordinator bound to one `main()` invocation. */
export interface ShutdownCoordinator {
  /** Bind the loaded `PluginLoader` for disposal at shutdown. */
  attachLoader: (loader: DisposableLoader) => void
  /** Bind an optional lifecycle emitter if `sessionEnd` should fire on early signal exit. */
  attachLifecycle: (
    lifecycle: ShutdownLifecycleHook,
    payload: () => { sid: string; cwd?: string; model?: string },
  ) => void
  /** Mark `sessionEnd` as already emitted by the normal run `finally` block. */
  markSessionEnded: () => void
  /** Run idempotent bounded disposal of plugins and Tier A child processes. */
  dispose: () => Promise<void>
}

/**
 * Create an idempotent shutdown coordinator and register a bounded exit guard
 * for `SIGTERM`/`SIGHUP` so interactive shutdown never hangs.
 */
export function createShutdownCoordinator(deps: ShutdownCoordinatorDeps = {}): ShutdownCoordinator {
  const graceMs = deps.graceMs ?? DEFAULT_TERMINATE_GRACE_MS
  const terminateChildren = deps.terminateChildren ?? terminateAllChildrenGraceful
  const registerGuard = deps.registerGuard ?? registerExitGuard

  let loader: DisposableLoader | null = null
  let lifecycle: ShutdownLifecycleHook | null = null
  let lifecyclePayload: (() => { sid: string; cwd?: string; model?: string }) | null = null
  let sessionEnded = false
  let disposePromise: Promise<void> | null = null

  const runDispose = (): Promise<void> => {
    if (disposePromise) return disposePromise
    disposePromise = (async () => {
      unregisterGuard()
      if (!sessionEnded && lifecycle?.sessionEnd && lifecyclePayload) {
        sessionEnded = true
        try {
          lifecycle.sessionEnd(lifecyclePayload())
        } catch {
          // best-effort shutdown notification
        }
      }
      if (loader) {
        try {
          await loader.dispose({ graceMs })
        } catch {
          // best-effort plugin teardown
        }
      }
      try {
        await terminateChildren(graceMs)
      } catch {
        // sync process.on("exit") SIGKILL fallback remains active
      }
    })()
    return disposePromise
  }

  const unregisterGuard = registerGuard(runDispose, { timeoutMs: graceMs * 2 + 250 })

  return {
    attachLoader(next: DisposableLoader): void {
      loader = next
    },
    attachLifecycle(
      next: ShutdownLifecycleHook,
      payload: () => { sid: string; cwd?: string; model?: string },
    ): void {
      lifecycle = next
      lifecyclePayload = payload
    },
    markSessionEnded(): void {
      sessionEnded = true
    },
    dispose: runDispose,
  }
}
