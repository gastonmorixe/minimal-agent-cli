/**
 * Terminal rows for the trust question about project plugins.
 *
 * Plugin ids and folder names come from the project, so they are not safe
 * text: {@link quoted} and {@link plain} make them safe and limit the length.
 *
 * @module ui/chrome/project-plugin-prompt
 */

import type { BlockedProjectPlugins } from "@minimal-agent/core/host-kit/plugin-loader"

import { stripAllTerminalControls } from "../sanitize-scrollback.ts"
import { c } from "../style/ansi.ts"

const MAX_NAMES = 10

/** One safe line of project text. */
function plain(text: string, max: number): string {
  const line = stripAllTerminalControls(text)
    // Format characters can reverse or hide text.
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/g, " ")
    .trim()
  return line.length > max ? `${line.slice(0, max)}...` : line
}

/**
 * A plugin id in quotes, so its words do not look like our text. A character
 * that is not printable ASCII shows as an escape: it can look like a
 * different letter, or like nothing.
 */
function quoted(id: string): string {
  const cut = id.length > 60 ? `${id.slice(0, 60)}...` : id
  return JSON.stringify(cut).replace(
    /[^\x20-\x7e]/gu,
    (ch) => `\\u{${(ch.codePointAt(0) ?? 0).toString(16)}}`,
  )
}

function names(ids: readonly string[]): string {
  const shown = ids.slice(0, MAX_NAMES).map(quoted)
  const more = ids.length - shown.length
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "")
}

/** The one line for a route that skips project plugins. No color: scripts read stderr. */
export function projectPluginsSkippedLine(blocked: BlockedProjectPlugins): string {
  const where = plain(blocked.root, 400)
  if (blocked.reason === "unreadable") {
    return `minimal-agent: skipped project plugins in ${where}: cannot read all files`
  }
  if (blocked.reason === "outside") {
    return (
      `minimal-agent: skipped project plugins (${names(blocked.ids)}) in ${where}: ` +
      "a manifest names a file outside that folder"
    )
  }
  const why = blocked.reason === "changed" ? "changed after your approval" : "not approved"
  return (
    `minimal-agent: skipped project plugins (${names(blocked.ids)}) in ${where}: ${why}. ` +
    "Start minimal-agent there in a terminal to approve them, or use --trust-project-plugins."
  )
}

/** Rows above the question. */
export function renderProjectPluginsIntro(blocked: BlockedProjectPlugins): string[] {
  const bar = `  ${c.faintWhite("│")}`
  const title =
    blocked.reason === "changed"
      ? "The plugins of this project changed"
      : "This project has its own plugins"
  return [
    "",
    `  ${c.bold(c.pink("⮕"))} ${c.bold(title)}`,
    `${bar} ${c.dim("folder:")}   ${plain(blocked.root, 400)}`,
    `${bar} ${c.dim("plugins:")}  ${names(blocked.ids)}`,
    ...(blocked.replaces.length > 0
      ? [`${bar} ${c.dim("replaces:")} ${c.bold(names(blocked.replaces))} (installed plugins)`]
      : []),
    `${bar} A plugin runs code with all your rights. Approve it only if you trust this project.`,
  ]
}

/** The question. The default is no. No trailing newline. */
export function renderProjectPluginsQuestion(): string {
  return `  ${c.faintWhite("│")} Load these plugins? ${c.dim("[y/N]")} `
}

/** The row after the answer. */
export function renderProjectPluginsResult(
  result: "approved" | "skipped" | "failed",
  detail = "",
): string[] {
  const text = {
    approved: "approved. A change in these files asks again.",
    skipped: "not loaded in this session. The next start asks again.",
    failed: `not loaded, the approval was not saved: ${plain(detail, 200)}`,
  }[result]
  return [`  ${c.faintWhite("╰")} ${c.dim(text)}`, ""]
}
