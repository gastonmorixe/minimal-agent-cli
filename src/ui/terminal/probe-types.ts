/**
 * Types of the terminal probe. The CLI asks the terminal for its name and for
 * OSC 7501 support, and the reply filter reports each answer.
 *
 * @module ui/terminal/probe-types
 */

/** What the CLI knows about the terminal after a probe. */
export interface TerminalProbe {
  /** True after the DA1 reply, or after 2 s. */
  settled: boolean
  /** The XTVERSION text, for example `iTerm2 3.7.11`, or null. */
  name: string | null
  /** The OSC 7501 reply payload, for example `?`, or null. */
  status: string | null
}

/** One answer of the terminal. `fence` is the DA1 reply, which comes last. */
export type ProbeReply =
  | { kind: "status"; payload: string }
  | { kind: "name"; text: string }
  | { kind: "fence" }
