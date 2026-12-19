/**
 * The error text for a session id prefix that matches more than one saved
 * session. `--resume`, `--resume-same-sid` and `dump` print the same line.
 *
 * @module commands/session-prefix-text
 */

import type { SessionTargetMatch } from "@minimal-agent/core/host/session-index"

/** The fields of a session index record that the text reads. */
export interface PrefixMatchRecord {
  sid: string
  /** True for the archived timeline that a history edit made. */
  backup?: boolean
}

/** Most sids that the line names. */
const MAX_SHOWN_SIDS = 8

/**
 * One line: the prefix, the number of sessions that match, and their full
 * ids, so the user can copy one. A backup is marked, because its id starts
 * with the id of the session it came from.
 */
export function ambiguousSessionPrefixText(
  prefix: string,
  matches: readonly PrefixMatchRecord[],
): string {
  const shown = matches
    .slice(0, MAX_SHOWN_SIDS)
    .map((m) => (m.backup === true ? `${m.sid} (backup)` : m.sid))
  const hidden = matches.length - shown.length
  const more = hidden > 0 ? `, and ${hidden} more` : ""
  return (
    `session id prefix ${JSON.stringify(prefix)} is ambiguous: ${matches.length} sessions match: ` +
    `${shown.join(", ")}${more}. Use a longer prefix or the full id.`
  )
}

/**
 * The error text for a `<sid|last>` target that did not resolve to one
 * session. The two causes are different for the user: an ambiguous prefix
 * (the session is there), or no saved session for `last` (`noneText`).
 */
export function sessionTargetFailureText(
  match: Exclude<SessionTargetMatch, { kind: "resolved" }>,
  noneText: string,
): string {
  return match.kind === "ambiguous"
    ? ambiguousSessionPrefixText(match.prefix, match.matches)
    : noneText
}
