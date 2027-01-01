/**
 * The wait for a login refresh at the end of the CLI, with its text for the
 * user. Core waits and reports. This file writes the lines to stderr, so that
 * JSON output on stdout stays valid. The lines name no account.
 *
 * @module startup/refresh-wait-notice
 */

import { type RefreshWaitNotice, withRefreshWait } from "@minimal-agent/core/host/auth-strategies"
import type { EntrypointStderr } from "./entry-args.ts"

/** The notice that writes one line for a slow wait, and one for a login that was possibly not saved. */
export function refreshWaitNotice(stderr: EntrypointStderr): RefreshWaitNotice {
  const line = (text: string): void => void stderr.write(`[minimal-agent] ${text}\n`)
  return {
    onSlow: (limitMs) =>
      line(`Saving a refreshed login before exit. This ends in ${limitMs / 1000} s at most.`),
    onUnsaved: () => line("The login refresh did not finish. You may need to sign in again."),
  }
}

/** Make `dispose` of `owner` also wait for an active login refresh, and tell the user when it is slow. */
export function withLoginRefreshWait<T extends { dispose: () => Promise<void> }>(
  owner: T,
  stderr: EntrypointStderr = process.stderr,
): T {
  return withRefreshWait(owner, refreshWaitNotice(stderr))
}
