/**
 * The host side of a rewind and of an undo. Core calls it around the write of
 * the session file: before it, to refuse while a turn or a compaction runs, and
 * after it, to replace the live messages and to print the marker.
 *
 * The prompt queue stays. After an act that sends nothing, the typed rows wait
 * (`repl-rewind-hold.ts`). The plugin gives each text: this module computes
 * nothing from the session.
 *
 * @module repl-rewind
 */

import { parseCommandLine } from "@minimal-agent/core/host-kit/command-registry"
import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { Message } from "@minimal-agent/core/sdk/messages"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import type { QueueHold } from "./repl-rewind-hold.ts"
import { composeRewindMarker } from "./ui/rewind-marker.ts"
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

const REFUSED = {
  turn: { code: "busy", text: "A turn is running. Nothing was removed." },
  compacting: { code: "compacting", text: "A compaction is running. Nothing was removed." },
  "no-core": { code: "busy", text: "The session is not ready. Nothing was removed." },
} as const

const two = (value: number): string => String(value).padStart(2, "0")

/**
 * End the note with the time of the act. Core does not add a text that is
 * already in the history, so 2 acts on one prompt need 2 different texts.
 */
function withTime(note: string, kind: "rewind" | "undo", at: Date): string {
  if (/\((?:rewind|undo) at \d{1,2}:\d\d(?::\d\d)?\)$/.test(note)) return note
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join(":")
  return `${note} (${kind} at ${time})`
}

/** The 4 lines of the old flow, for an act with no marker data. */
function plainLines(done: {
  kind: string
  removedChatId?: unknown
  removedRecords?: unknown
}): string[] {
  const lines = ["↶ Conversation rewound"]
  const { removedChatId: id, removedRecords: count } = done
  if (typeof id === "string") {
    lines.push(`  Original conversation timeline backup: ${id}`, `  Resume it with: --resume ${id}`)
  }
  if (typeof count === "number") {
    lines.push(`  Dropped ${count} future record${count === 1 ? "" : "s"}.`)
  }
  return lines
}

/** The file is already cut: a failed save or paint must not stop the next step. */
function attempt(step: () => void): void {
  try {
    step()
  } catch {
    // Queue persistence and terminal paint are noncritical here.
  }
}

/**
 * Make the rewind host.
 *
 * @param deps - The live-area collaborators.
 * @returns The host.
 */
export function createRewindHost(deps: RewindHostDeps): RewindHost {
  let marker: RewindMarkerData | null = null
  return {
    beforeWrite() {
      const reason = deps.busy() ?? (deps.core() ? null : "no-core")
      if (reason === null) return
      const { code, text } = REFUSED[reason]
      throw Object.assign(new Error(text), { code })
    },
    async afterWrite(done) {
      const core = deps.core()
      core?.replaceMessages(done.modelMessages)
      const data = marker
      marker = null
      const note = data?.note?.trim()
      if (note) {
        const text = withTime(note, done.kind, new Date())
        core?.addSessionContext([{ text, position: "after" }])
      }
      // Mark the rows first, so that the saved queue and the band have the marks.
      if (done.mode === "stop" || done.kind === "undo") deps.hold.start(deps.queue)
      attempt(() => deps.persistQueue())
      attempt(() => deps.renderDecoration())
      attempt(() =>
        deps.writeBlock(data ? composeRewindMarker(data, deps.columns() ?? 80) : plainLines(done)),
      )
      // False: the messages come from the file, not from a cut of the live array.
      return false
    },
    setMarker(data) {
      marker = data
    },
  }
}

/** The fields of a raw record that the note needs. Each one can be absent. */
interface NoteRecord {
  kind?: unknown
  ts?: unknown
  notePending?: { text?: unknown } | null
}

/**
 * Find the note of an act that has no user record after it, for example after
 * a "Rewind and stop". A resumed session gives this note to the model.
 *
 * @param records - The raw session records.
 * @returns The full note, or null.
 */
export function pendingRewindNote(records: readonly unknown[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i] as NoteRecord | null | undefined
    if (record?.kind === "user") return null
    if (record?.kind !== "history_edit" && record?.kind !== "history_restore") continue
    const text = record.notePending?.text
    if (typeof text !== "string" || !text.trim()) return null
    const at = new Date(typeof record.ts === "string" ? record.ts : Number.NaN)
    if (Number.isNaN(at.getTime())) return text.trim()
    return withTime(text.trim(), record.kind === "history_edit" ? "rewind" : "undo", at)
  }
  return null
}

/**
 * Tell if a typed line is the command `/rewind` or `/undo`. The command must be
 * the whole text. Spaces after it are permitted.
 *
 * @param text - The submitted line.
 * @returns The command, `not-whole` for a line with more text, or null for
 *   each other line.
 */
export function isRewindCommandLine(text: string): "rewind" | "undo" | "not-whole" | null {
  const command = parseCommandLine(text)
  if (command?.name !== "rewind" && command?.name !== "undo") return null
  return command.argv ? "not-whole" : command.name
}
