/**
 * CommandSpec for `sessions inspect` (handler: `./inspect.ts`).
 *
 * @module commands/inspect.command
 */

import type { CommandSpec } from "@minimal-agent/core/plugin-api/types/cli-contract"

/** Inspect a request from saved session history. */
export const INSPECT_COMMAND: CommandSpec = {
  name: "inspect",
  summary: "Inspect the request context of a saved session",
  usage: ["sessions inspect <sid|last> [--next] [--debug] [--verbose]"],
  args: [{ name: "sid", summary: "Session id, or last for the newest session", required: true }],
  flags: [
    {
      name: "next",
      type: "boolean",
      value: "none",
      summary: "Preview the next request context from saved history without adding a prompt",
    },
  ],
  description: [
    "By default, reconstruct the request up to but not including the last recorded assistant response.",
    "Print one TUI debug frame and exit. Use --verbose for expanded lines. No request is sent.",
    "System and tool details need a matching local network capture. Otherwise only saved history is shown.",
  ],
}
