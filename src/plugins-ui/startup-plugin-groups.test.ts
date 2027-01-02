/**
 * The startup tree groups the advertised tools by the plugin that gives them.
 * A tool with no plugin goes into a generic group that names its source.
 */

import { describe, expect, test } from "bun:test"

import { type StartupPluginSource, startupPluginsView } from "./startup-plugin-groups.ts"

const SOURCE: StartupPluginSource = {
  loadedPackages: () => [
    { id: "ma-fetch", name: "Fetch" },
    { id: "ma-skills", name: "Skills" },
    { id: "cache", name: "Cache" },
  ],
  toolOwners: () =>
    new Map([
      ["Fetch", { pluginId: "ma-fetch" }],
      ["Skill", { pluginId: "ma-skills" }],
      ["MailRead", { pluginId: "ma-skills", dynamicSource: "/home/u/.agents/skills/mail" }],
      ["MailSend", { pluginId: "ma-skills", dynamicSource: "/home/u/.agents/skills/mail" }],
    ]),
}
const TOOLS = ["Fetch", "Skill", "MailRead", "MailSend"].map((name) => ({ name }))

/** The view with tool names only, for short expectations. */
function shape(view: ReturnType<typeof startupPluginsView>) {
  return {
    loaded: view.loaded,
    groups: view.groups.map((g) => [g.label, g.tools.map((t) => t.name)]),
    quiet: view.quiet,
  }
}

describe("startupPluginsView", () => {
  test("groups by plugin, with built-in first and one group for each skill", () => {
    expect(shape(startupPluginsView(SOURCE, TOOLS, null, ["Bash", "Read"]))).toEqual({
      loaded: 3,
      groups: [
        ["built-in", ["Bash", "Read"]],
        ["Fetch", ["Fetch"]],
        ["Skills", ["Skill"]],
        ["Skills: mail", ["MailRead", "MailSend"]],
      ],
      quiet: ["Cache"],
    })
  })

  test("a tool with no known owner goes into the group other", () => {
    const view = startupPluginsView(SOURCE, [{ name: "Ghost" }], null, [])
    expect(shape(view).groups).toEqual([["other", ["Ghost"]]])
  })

  test("the tool policy applies to built-in and plugin tools", () => {
    const policy = { kind: "allow-list", tools: ["Read", "Fetch"] } as const
    const view = shape(startupPluginsView(SOURCE, TOOLS, policy, ["Bash", "Read"]))
    expect(view.groups).toEqual([
      ["built-in", ["Read"]],
      ["Fetch", ["Fetch"]],
    ])
    expect(view.quiet).toEqual(["Skills", "Cache"])
  })

  test("terminal controls in a plugin name or a skill folder are removed", () => {
    const view = startupPluginsView(
      {
        loadedPackages: () => [{ id: "x", name: "E\x1b[31mvil\n" }],
        toolOwners: () => new Map([["T", { pluginId: "x", dynamicSource: "/s/a\x1b[2Jb" }]]),
      },
      [{ name: "T" }],
      null,
      [],
    )
    expect(view.groups[0]?.label).toBe("Evil: ab")
    expect(view.quiet).toEqual([])
  })
})
