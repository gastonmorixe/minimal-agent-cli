/**
 * The exit code of a one-shot run, from the end of its last turn. This is the
 * only place that decides it, for each output format. The words for the user
 * are in `startup/run-non-interactive.ts` and `startup/turn-notice-text.ts`.
 *
 * Three codes do not come from the end of a turn, so they are not here: a failed
 * `--output-schema` check (1), a dropped stray stdout write (1), and SIGTERM
 * (143). On the text route, a run that throws ends in `main()` with code 1.
 *
 * @module oneshot/exit-code
 */

import { cutStreamReason, type TurnEnd } from "./result-line.ts"

/** The exit code that the end of a turn gives. */
export function oneShotExitCode(end: TurnEnd): number {
  switch (end?.outcome) {
    case "failed":
    case "waiting":
      return 1
    case "truncated":
      // A cut stream or an incomplete reply. The `max_tokens` cap has no such reason.
      return cutStreamReason(end) === undefined ? 0 : 1
    default:
      // `completed`, also with an unknown stop reason, and `aborted`.
      return 0
  }
}
