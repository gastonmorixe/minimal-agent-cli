/**
 * The host side of a rewind and of an undo. Core calls it around the write of
 * the session file: before it, to refuse while a turn or a compaction runs, and
 * after it, to replace the live messages and to print the marker.
 *
 * Wave 0: all functions are stubs. WP-L4 writes the code.
 *
 * @module repl-rewind
 */

import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { Message } from "@minimal-agent/core/sdk/messages"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import type { QueueHold } from "./repl-rewind-hold.ts"
import type { RewindMarkerData } from "./ui/rewind-panel-types.ts"

/** Collaborators from the live-area closure. */
export interface RewindHostDeps {
  queue: ReplQueueItem[]
  persistQueue(): void
  renderDecoration(): void
  columns(): number | undefined
  /** Print one block in the scrollback. */
  writeBlock(lines: string[]): void
  core(): AgentCore | undefined
  /** What runs now, or null. */
  busy(): "turn" | "compacting" | null
  hold: QueueHold
}

/** The same shape as `RewindHostHandler` of core, plus the marker. */
export interface RewindHost {
  /** Refuse the act: throw an Error with the `code` `busy` or `compacting`. */
  beforeWrite(p: { kind: "rewind" | "undo" }): void
  /** Apply the act in the live session. True when the host cut the live array. */
  afterWrite(done: {
    kind: "rewind" | "undo"
    mode: "send" | "stop"
    modelMessages: Message[]
  }): Promise<boolean>
  /** Keep the marker data of the last panel view. Null at the close of the overlay. */
  setMarker(data: RewindMarkerData | null): void
}

/**
 * Make the rewind host. Wave 0 stub: it refuses each act with the code `busy`,
 * so core writes nothing for a host that cannot apply the act.
 *
 * @param _deps - The live-area collaborators.
 * @returns The host.
 */
export function createRewindHost(_deps: RewindHostDeps): RewindHost {
  return {
    beforeWrite() {
      throw Object.assign(new Error("Rewind is not available in this build."), { code: "busy" })
    },
    afterWrite: () => Promise.resolve(false),
    setMarker() {},
  }
}

/**
 * Find the note of a "Rewind and stop" that has no user record after it. A
 * resumed session gives this note to the model. Wave 0 stub: no note.
 *
 * @param _records - The raw session records.
 * @returns The full note, or null.
 */
export function pendingRewindNote(_records: readonly unknown[]): string | null {
  return null
}

/**
 * Tell if a typed line is the command `/rewind` or `/undo`. Wave 0 stub: null,
 * so each line takes the route of today.
 *
 * @param _text - The submitted line.
 * @returns The command, `not-whole` for a line with more text, or null for
 *   each other line.
 */
export function isRewindCommandLine(_text: string): "rewind" | "undo" | "not-whole" | null {
  return null
}
