/**
 * Group the advertised tools by their source, for the `plugins` row of the
 * startup tree.
 *
 * Group order: `built-in` (the core tools), then the plugins in the order of
 * their tools, then `other` (a tool with no known owner). A tool that a
 * plugin registered at run time goes into its own group, for example
 * `Skills: mail` for the tools of the `mail` skill.
 *
 * Plugin names and skill folders are external text, so terminal controls are
 * removed from each label.
 *
 * @module plugins-ui/startup-plugin-groups
 */

import { basename } from "node:path"

import { BUILTIN_TOOL_NAMES } from "@minimal-agent/core/host/tool-catalog"
import { applyToolNamePolicy, type ToolNamePolicy } from "@minimal-agent/core/sdk/tool-filter"

import type { StartupPluginGroup, StartupPluginsView } from "../ui/chrome/startup-plugins-row.ts"
import { stripAllTerminalControls } from "../ui/sanitize-scrollback.ts"
import { startupToolEntries } from "./startup-tool-entries.ts"

/** The slice of `PluginLoader` that this module reads. */
export interface StartupPluginSource {
  loadedPackages(): ReadonlyArray<{ readonly id: string; readonly name: string }>
  toolOwners(): ReadonlyMap<string, { readonly pluginId: string; readonly dynamicSource?: string }>
}

/** The label of the core tools. */
export const BUILTIN_GROUP_LABEL = "built-in"
/** The label of the tools with no known owner. */
export const OTHER_GROUP_LABEL = "other"

const clean = (text: string): string => stripAllTerminalControls(text).trim()

/**
 * Build the data of the `plugins` row.
 *
 * @param source - The plugin loader.
 * @param pluginTools - The available plugin tools, in advertised order.
 * @param policy - The tool name policy of this run (`--tools`).
 * @param builtins - The names of the core tools.
 */
export function startupPluginsView(
  source: StartupPluginSource,
  pluginTools: ReadonlyArray<{ readonly name: string }>,
  policy: ToolNamePolicy,
  builtins: Iterable<string> = BUILTIN_TOOL_NAMES,
): StartupPluginsView {
  const packages = source.loadedPackages()
  const names = new Map(packages.map((p) => [p.id, clean(p.name) || p.id]))
  const owners = source.toolOwners()

  const groups: StartupPluginGroup[] = []
  const core = applyToolNamePolicy(
    [...builtins].map((name) => ({ name })),
    policy,
  )
  if (core.length > 0) groups.push({ label: BUILTIN_GROUP_LABEL, tools: startupToolEntries(core) })

  const buckets = new Map<string, { label: string; tools: { readonly name: string }[] }>()
  const orphans: { readonly name: string }[] = []
  const active = new Set<string>()
  for (const tool of applyToolNamePolicy(pluginTools, policy)) {
    const owner = owners.get(tool.name)
    if (owner === undefined) {
      orphans.push(tool)
      continue
    }
    active.add(owner.pluginId)
    const key = JSON.stringify([owner.pluginId, owner.dynamicSource ?? null])
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      const plugin = names.get(owner.pluginId) ?? clean(owner.pluginId)
      const from = owner.dynamicSource === undefined ? "" : clean(basename(owner.dynamicSource))
      bucket = { label: from === "" ? plugin : `${plugin}: ${from}`, tools: [] }
      buckets.set(key, bucket)
    }
    bucket.tools.push(tool)
  }
  for (const { label, tools } of buckets.values()) {
    groups.push({ label, tools: startupToolEntries(tools) })
  }
  if (orphans.length > 0) {
    groups.push({ label: OTHER_GROUP_LABEL, tools: startupToolEntries(orphans) })
  }

  return {
    loaded: packages.length,
    groups,
    quiet: packages.filter((p) => !active.has(p.id)).map((p) => names.get(p.id) ?? p.id),
  }
}
