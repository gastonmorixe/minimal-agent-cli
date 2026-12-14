/**
 * A tool block reaches the scrollback when its call ends, not when it starts.
 * So the rows must fit the terminal width at that time. A resize while the
 * call runs (a long sub-agent wait, a narrower client that takes the pane)
 * must not paint the block at the start width.
 */

import { describe, expect, it } from "bun:test"
import type { ToolViewEvent } from "@minimal-agent/core/host-kit/tool-executor-adapter"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { createReplToolView } from "./tool-view.ts"

const LONG =
  "A71 stopped early because the lead sent a budget notice (m-8482c753) before any work started. None of steps 1 to 7 is done."

function tool(name: string, input: Record<string, unknown> = {}) {
  return { type: "tool_use" as const, id: "t1", name, input }
}

interface ResizeCase {
  name: string
  input?: Record<string, unknown>
  outcome: Record<string, unknown>
  /** A built-in tool writes its header at the start. A plugin tool writes it at the end. */
  pluginTool?: boolean
  /** A call in a wave of 2 or more keeps its rows until it ends. */
  concurrent?: boolean
}

/** Run one call: start at 142 columns, end at 81. Returns the plain rows, in write order. */
async function rowsAcrossResize(c: ResizeCase): Promise<string[]> {
  let cols = 142
  const rows: string[] = []
  const view = createReplToolView({
    writeTranscript: (line) => rows.push(...line.split("\n")),
    presentation: new Map(),
    columns: () => cols,
  })
  const t = tool(c.name, c.input)
  await view.onToolEvent({
    type: "started",
    tool: t,
    pluginTool: c.pluginTool ?? true,
    ...(c.concurrent ? { concurrent: true } : {}),
  } as unknown as ToolViewEvent)
  const atStart = rows.length
  cols = 81
  await view.onToolEvent({
    type: "outcome",
    tool: t,
    outcome: { isError: false, findings: [], ...c.outcome },
  } as unknown as ToolViewEvent)
  view.flushPending()
  return rows.slice(atStart).map((r) => stripAnsi(r))
}

function expectAllFit(rows: string[], maxCells: number): void {
  expect(rows.length).toBeGreaterThan(0)
  for (const row of rows) expect(displayWidth(row)).toBeLessThanOrEqual(maxCells)
}

describe("createReplToolView: terminal resize while a call runs", () => {
  it("fits a display body to the width at the end of the call", async () => {
    const rows = await rowsAcrossResize({
      name: "SubAgentsAgentResult",
      outcome: { content: "ok", display: LONG, displayFooter: "x" },
    })
    expectAllFit(rows, 80)
  })

  it("fits the body of a built-in tool whose header was written at the start", async () => {
    // Read writes its header live at 142 columns. Only the rows written after
    // the resize must fit 81: the header row already reached the scrollback.
    const rows = await rowsAcrossResize({
      name: "Read",
      input: { file_path: "a.txt" },
      pluginTool: false,
      outcome: { content: `${LONG} ${LONG}` },
    })
    expectAllFit(rows, 80)
  })

  it("fits every row of a wave call, header included, to the width at flush", async () => {
    const rows = await rowsAcrossResize({
      name: "Read",
      input: { file_path: `${"deep/".repeat(30)}a.txt` },
      pluginTool: false,
      concurrent: true,
      outcome: { content: `${LONG} ${LONG}` },
    })
    expect(rows.some((r) => r.includes("╭"))).toBe(true)
    expectAllFit(rows, 80)
  })

  it("fits the findings panel to the same width as the preview", async () => {
    const rows = await rowsAcrossResize({
      name: "SubAgentsAgentResult",
      outcome: {
        content: "ok",
        findings: [{ severity: "warning", message: `${LONG} ${LONG}`, line: 1, source: "lint" }],
      },
    })
    expect(rows.some((r) => r.includes("A71"))).toBe(true)
    expectAllFit(rows, 80)
  })

  it("fits each streamed Bash row to the injected width, not to process.stdout", async () => {
    const rows: string[] = []
    const view = createReplToolView({
      writeTranscript: (line) => rows.push(...line.split("\n")),
      presentation: new Map(),
      columns: () => 60,
    })
    const bash = { type: "tool_use" as const, id: "b1", name: "Bash", input: { command: "x" } }
    await view.onToolEvent({
      type: "started",
      tool: bash,
      pluginTool: false,
    } as unknown as ToolViewEvent)
    await view.onToolEvent({
      type: "output",
      tool: bash,
      chunk: `${LONG}\n${LONG}\n${LONG}\n`,
    } as unknown as ToolViewEvent)
    await view.onToolEvent({
      type: "executed",
      tool: bash,
      isError: false,
    } as unknown as ToolViewEvent)
    const body = rows.map((r) => stripAnsi(r)).filter((r) => r.includes("A71"))
    expect(body.length).toBeGreaterThan(0)
    for (const row of body) expect(displayWidth(row)).toBeLessThanOrEqual(59)
  })

  it("fits a content body to the width at the end of the call", async () => {
    const rows = await rowsAcrossResize({
      name: "SubAgentsMailbox",
      outcome: { content: `${LONG} ${LONG}` },
    })
    expectAllFit(rows, 80)
  })
})
