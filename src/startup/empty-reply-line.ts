/**
 * The stderr line of a one-shot `json` or `open-responses` run for a retry after
 * an empty reply, or after a reply that closed before its end. These retries can
 * have no limit and the stdout of these routes does not show them, so a run with no
 * operator would wait with no sign.
 *
 * @module startup/empty-reply-line
 */

import { TERMINAL_LESS_TAG } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"

import { renderHumanProgressLine } from "../print-mode.ts"
import { RETRY_CHAIN_REPAINT_MIN_MS } from "../ui/status/scrollback.ts"

/**
 * Make the event listener. It writes the first retry of a turn, then one line at
 * most each {@link RETRY_CHAIN_REPAINT_MIN_MS}, the limit of the text route.
 */
export function emptyReplyLines(
  stderr: (chunk: string) => void,
  now: () => number = () => performance.now(),
): (event: AgentEvent) => void {
  let last: number | undefined
  return (event) => {
    if (event.type === "turn_started") last = undefined
    if (event.type !== "status") return
    // The pause after the last retry has the same cause: it is not a retry.
    const closed = event.phase === "retrying" && event.cause === TERMINAL_LESS_TAG
    if (!closed && event.detail !== "empty_reply") return
    const line = renderHumanProgressLine(event)
    if (line === "" || (last !== undefined && now() - last < RETRY_CHAIN_REPAINT_MIN_MS)) return
    last = now()
    stderr(`${line}\n`)
  }
}
