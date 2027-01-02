/**
 * Render the `plugins` row of the startup tree, with one sub-row for each
 * group of tools:
 *
 *     │ plugins    27 loaded · 65 tools
 *     │   ├ built-in      » Bash · ▸ Read
 *     │   ├ Fetch         ⤓ Fetch
 *     │   ├ Skills: mail  ◆ MailRead · ◆ MailSend
 *     │   └ no tools      Cache · Hooks
 *
 * (each line also has the 2-space left indent that tree.ts uses.)
 *
 * A tool list that is too long wraps below its own column, so every name
 * stays visible. Pure: it returns lines and prints nothing.
 *
 * @module ui/chrome/startup-plugins-row
 */

import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { c } from "../style/ansi.ts"
import { type StartupToolEntry, wrapStartupToolsRows } from "./startup-tools-row.ts"

/** One sub-row: a plugin (or a generic source) and the tools it gives. */
export interface StartupPluginGroup {
  readonly label: string
  readonly tools: ReadonlyArray<StartupToolEntry>
}

/** The data of the `plugins` row. */
export interface StartupPluginsView {
  /** The number of loaded plugins, with and without tools. */
  readonly loaded: number
  readonly groups: ReadonlyArray<StartupPluginGroup>
  /** The names of the loaded plugins that give no tool. */
  readonly quiet: ReadonlyArray<string>
}

/** Options for {@link renderStartupPluginsRow}. */
export interface StartupPluginsRowOptions {
  /** Terminal width. Each line fits in it. */
  readonly cols: number
  /** True when this row closes the tree (draw `╰`). */
  readonly last: boolean
}

/** The label of the sub-row that lists the plugins with no tool. */
const QUIET_LABEL = "no tools"

/** The widest label column. A longer label is cut. */
const MAX_LABEL_WIDTH = 24

/** Cells of a sub-row before its label: `  │   ├ `. */
const CHILD_INDENT = 8

/** Render the row and its sub-rows. A view with no plugin and no tool gives `[]`. */
export function renderStartupPluginsRow(
  view: StartupPluginsView,
  { cols, last }: StartupPluginsRowOptions,
): string[] {
  const toolCount = view.groups.reduce((sum, g) => sum + g.tools.length, 0)
  if (view.loaded === 0 && toolCount === 0) return []

  const children: StartupPluginGroup[] = [...view.groups]
  if (view.quiet.length > 0) {
    children.push({ label: QUIET_LABEL, tools: view.quiet.map((name) => ({ name })) })
  }

  const sep = c.dim(" · ")
  const summary = `${view.loaded} loaded${sep}${toolCount} ${toolCount === 1 ? "tool" : "tools"}`
  const lines = [`  ${c.faintWhite(last ? "╰" : "│")} ${c.sky("plugins".padEnd(9))}  ${summary}`]

  const gutter = last ? " " : c.faintWhite("│")
  const widest = Math.max(0, ...children.map((g) => displayWidth(g.label)))
  const labelWidth = Math.min(widest, MAX_LABEL_WIDTH)
  const toolsWidth = Math.max(1, cols - CHILD_INDENT - labelWidth - 2)

  children.forEach((group, i) => {
    const isLast = i === children.length - 1
    const label = truncateDisplayWidth(group.label, labelWidth)
    const pad = " ".repeat(Math.max(0, labelWidth - displayWidth(label)))
    wrapStartupToolsRows(group.tools, toolsWidth).forEach((value, n) => {
      const glyph = n === 0 ? c.faintWhite(isLast ? "└" : "├") : isLast ? " " : c.faintWhite("│")
      const column = n === 0 ? `${c.dim(label)}${pad}` : " ".repeat(labelWidth)
      lines.push(`  ${gutter}   ${glyph} ${column}  ${value}`)
    })
  })
  return lines.map((line) => truncateDisplayWidth(line, cols))
}
