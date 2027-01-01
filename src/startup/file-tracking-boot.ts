/**
 * Open the file-observation store of a session (`<sid>.files.jsonl`), for the
 * normal start and for host resume.
 *
 * Edit and Write make no check when they get no store. So this function always
 * gives one: with records that cannot be read, the store is empty and each
 * change needs a new Read. When no store can be made for the file, the records
 * stay in memory. Each case gives one warning.
 *
 * @module startup/file-tracking-boot
 */

import { accessSync, constants } from "node:fs"

import {
  FileTrackingStore,
  fileTrackingPath,
} from "@minimal-agent/core/host-kit/file-tracking-store"

import {
  renderFileRecordsUnreadableWarning,
  renderStoreUnavailableWarning,
} from "../ui/chrome/session-store-boot.ts"
import { type CommandOutput, writeCommandRows } from "../ui/command-output.ts"

/**
 * Open the store. It never gives null.
 *
 * @param sid - the session id.
 * @param dir - the sessions directory.
 * @param output - the warning stream. Not stdout: it can hold protocol lines.
 * @param forkedFrom - the source session of a fork. `SessionStore.fork` copies
 *   its records and is silent when it cannot read them.
 */
export function openFileTracking(
  sid: string,
  dir: string,
  output: CommandOutput,
  forkedFrom?: string,
): FileTrackingStore {
  const cwd = process.cwd()
  try {
    const store = new FileTrackingStore({ sid, dir, cwd })
    const source = forkedFrom === undefined ? store.path : fileTrackingPath(forkedFrom, dir)
    const error = store.openError ?? readFault(source)
    if (error) {
      const path = store.openError ? store.path : source
      const reason = error.code ?? error.message
      writeCommandRows(renderFileRecordsUnreadableWarning(path, reason), output)
    }
    return store
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    writeCommandRows(renderStoreUnavailableWarning("file-tracking", reason), output)
    return new FileTrackingStore({ sid, cwd })
  }
}

/** The error when a file exists but cannot be read. An absent file is not a fault. */
function readFault(path: string): NodeJS.ErrnoException | undefined {
  try {
    accessSync(path, constants.R_OK)
  } catch (err) {
    const error = err as NodeJS.ErrnoException
    if (error.code !== "ENOENT") return error
  }
  return undefined
}
