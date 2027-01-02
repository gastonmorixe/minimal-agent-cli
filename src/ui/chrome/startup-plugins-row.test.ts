import { describe, expect, test } from "bun:test"

import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { renderStartupPluginsRow, type StartupPluginsView } from "./startup-plugins-row.ts"

const VIEW: StartupPluginsView = {
  loaded: 3,
  groups: [
    { label: "built-in", tools: [{ name: "Bash", icon: "»" }] },
    { label: "Fetch", tools: [{ name: "Fetch", icon: "⤓" }] },
  ],
  quiet: ["Cache", "Hooks"],
}

function render(view: StartupPluginsView, cols: number, last: boolean): string[] {
  return renderStartupPluginsRow(view, { cols, last }).map(stripAnsi)
}

describe("renderStartupPluginsRow", () => {
  test("one sub-row for each group, then the plugins with no tools", () => {
    expect(render(VIEW, 80, false)).toEqual([
      "  │ plugins    3 loaded · 2 tools",
      "  │   ├ built-in  » Bash",
      "  │   ├ Fetch     ⤓ Fetch",
      "  │   └ no tools  Cache · Hooks",
    ])
  })

  test("the last row closes the tree and has a blank gutter below it", () => {
    expect(render({ ...VIEW, quiet: [] }, 80, true)).toEqual([
      "  ╰ plugins    3 loaded · 2 tools",
      "      ├ built-in  » Bash",
      "      └ Fetch     ⤓ Fetch",
    ])
  })

  test("a long tool list wraps below the tools column and keeps every name", () => {
    const names = ["AlphaTool", "BravoTool", "CharlieTool", "DeltaTool"]
    const view = {
      loaded: 1,
      groups: [
        { label: "Big", tools: names.map((name) => ({ name })) },
        { label: "Small", tools: [{ name: "One" }] },
      ],
      quiet: [],
    }
    const lines = render(view, 40, false)
    expect(lines).toEqual([
      "  │ plugins    1 loaded · 5 tools",
      "  │   ├ Big    AlphaTool · BravoTool",
      "  │   │        CharlieTool · DeltaTool",
      "  │   └ Small  One",
    ])
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(40)
  })

  test("a very long label is cut, so the tools stay visible", () => {
    const view = {
      loaded: 1,
      groups: [{ label: "A plugin with a very long name", tools: [{ name: "One" }] }],
      quiet: [],
    }
    const line = render(view, 60, true)[1] ?? ""
    expect(line).toContain("...")
    expect(line).toEndWith("  One")
  })

  test("one tool has no plural, and an empty view gives no line", () => {
    const one = { loaded: 1, groups: [{ label: "a", tools: [{ name: "T" }] }], quiet: [] }
    expect(render(one, 80, true)[0]).toBe("  ╰ plugins    1 loaded · 1 tool")
    expect(render({ loaded: 0, groups: [], quiet: [] }, 80, true)).toEqual([])
  })
})
