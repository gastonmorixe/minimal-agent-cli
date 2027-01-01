/**
 * Read the numbers that core keeps in the record of a completed Edit or Write
 * (`outcome.data`): line numbers and line counts, never text of the file.
 *
 * The record comes from a file on disk, so each value gets a strict check. A
 * caller that gets `undefined` must show no line number and no "new file"
 * label: wrong information is worse than none. The functions never throw.
 *
 * @module stored-change
 */

import { viewPersistedOutcome } from "@minimal-agent/core/plugin-api"

/** Same limit as the writer (`EDIT_LINES_MAX_MATCHES` in core). */
const MAX_MATCHES = 100
/** Above the line count of each file that the tools can edit. */
const MAX_LINE = 1_000_000_000

const isCount = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_LINE

/** The `data` object of a stored outcome with the known version. */
function changeData(content: unknown, outcome: unknown): Record<string, unknown> | undefined {
  const data = viewPersistedOutcome(content, outcome)?.data
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined
  const record = data as Record<string, unknown>
  return record.v === 1 ? record : undefined
}

/**
 * The old start line of each match of a completed Edit.
 *
 * @param content - The `content` of the stored `tool_result`.
 * @param outcome - The stored `outcome` value. Not validated by the caller.
 * @param oldString - The `old_string` of the call.
 * @param replaceAll - True when the call has `replace_all`. Else one match is valid.
 */
export function storedEditLines(
  content: unknown,
  outcome: unknown,
  oldString: string,
  replaceAll: boolean,
): number[] | undefined {
  const data = changeData(content, outcome)
  const lines = data?.lines
  if (!Array.isArray(lines) || lines.length === 0 || lines.length !== data?.matches)
    return undefined
  if (lines.length > (replaceAll ? MAX_MATCHES : 1)) return undefined
  // A match ends this many lines after its start. The next one cannot start before that.
  const height = oldString.split("\n").length - 1
  let end = 1
  for (const line of lines as unknown[]) {
    if (!isCount(line) || line < end) return undefined
    end = line + height
  }
  return lines as number[]
}

/** What the record tells about a completed Write. */
export type StoredWrite = { newFile: true } | { newFile: false; added: number; removed: number }

/**
 * What a completed Write did: a new file, or the line counts of a change.
 *
 * @param content - The `content` of the stored `tool_result`.
 * @param outcome - The stored `outcome` value. Not validated by the caller.
 * @param lineCount - The number of lines that the call wrote.
 */
export function storedWrite(
  content: unknown,
  outcome: unknown,
  lineCount: number,
): StoredWrite | undefined {
  const data = changeData(content, outcome)
  if (data === undefined) return undefined
  const { newFile, added, removed } = data
  if (newFile !== undefined) {
    return newFile === true && added === undefined && removed === undefined
      ? { newFile }
      : undefined
  }
  if (!isCount(added) || !isCount(removed)) return undefined
  if (added > lineCount || added + removed === 0) return undefined
  return { newFile: false, added, removed }
}
