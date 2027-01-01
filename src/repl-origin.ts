/**
 * The origin of a queue row: who wrote the text. The session record of the
 * prompt keeps it, so the rewind list can tell a typed prompt from a report.
 *
 * @module repl-origin
 */

import type { UserRecordOrigin } from "@minimal-agent/core/host-kit/session-store"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"

/** The longest `injectSource` label in a record, in characters. */
const MAX_LABEL = 64

/**
 * Give the origin of one queue row.
 *
 * A row with an inject label or a schedule is an inject, whatever its source
 * is. A row with no source is `command` for a slash line, else `user`: a queue
 * file of an older build has no source.
 *
 * @param item - The queue row.
 * @returns The origin for the session record.
 */
export function originOfItem(item: ReplQueueItem): UserRecordOrigin {
  if (item.injectSource) {
    return { source: "inject", injectSource: item.injectSource.slice(0, MAX_LABEL) }
  }
  if (item.schedule) return { source: "inject" }
  return { source: item.source ?? (item.kind === "command" ? "command" : "user") }
}

/**
 * Give the one origin of rows that go to the model as one text. The first row
 * decides, so the caller must pass rows of one group: all typed or all not
 * typed. This function does not set `midTurn`.
 *
 * @param items - The rows, in queue order.
 * @returns The origin of the first row, or `user` for no rows.
 */
export function originOfItems(items: readonly ReplQueueItem[]): UserRecordOrigin {
  const first = items[0]
  return first ? originOfItem(first) : { source: "user" }
}
