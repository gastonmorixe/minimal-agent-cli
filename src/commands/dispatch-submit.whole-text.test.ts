/**
 * The whole-text rule (RW-163): `/undo` and `/rewind` run only when the command
 * is the whole text. A line with more text goes to the model as typed.
 *
 * @module commands/dispatch-submit.whole-text.test
 */

import { describe, expect, it } from "bun:test"
import { type DispatchSubmitDeps, dispatchCommandAndApply } from "./dispatch-submit.ts"

/** The loader has `/undo` and `/rewind` of `pluginId`, and the rewind switch is `ux`. */
function harness(ux: "0" | "1" = "1", pluginId = "history-edit") {
  const ran: string[] = []
  const echoed: string[] = []
  const enqueued: unknown[][] = []
  const deps: DispatchSubmitDeps = {
    loader: {
      dispatchCommand: async (line) => {
        ran.push(line)
        return { kind: "none" }
      },
      bus: () => ({ emit: () => {} }),
      listCommandInfo: () => ["undo", "rewind"].map((name) => ({ name, pluginId })),
    },
    writeNoticeLines: () => {},
    liveCols: () => 80,
    enqueuePrompt: (...args) => enqueued.push(args),
    displayText: (text) => text,
    resolvePrompt: () => ({ prompt: "> " }),
    flushCommandLine: (text) => echoed.push(text),
    compactStream: {},
    env: { MINIMAL_AGENT_REWIND_UX: ux },
  }
  return { deps, ran, echoed, enqueued }
}

describe("/undo and /rewind as the whole text", () => {
  it.each(["/undo", "/rewind", "/undo  ", "/rewind \n"])("%j runs the command", async (line) => {
    const h = harness()
    await dispatchCommandAndApply(h.deps, line)
    expect(h.ran).toEqual([line])
    expect(h.enqueued).toEqual([])
  })

  it.each(["/undo now", "/rewind to the first prompt", "/undo the last\nchange"])(
    "%j is sent as a typed prompt, one time",
    async (line) => {
      const h = harness()
      const at = new Date("2027-01-01T16:20:00Z")
      await dispatchCommandAndApply(h.deps, line, [`❯ ${line}`], at)
      expect(h.ran).toEqual([])
      // The queue prints the prompt when its turn starts. An echo here prints it 2 times.
      expect(h.echoed).toEqual([])
      expect(h.enqueued).toEqual([[line, [`❯ ${line}`], at, "user"]])
    },
  )

  it.each([
    ["1", "history-edit", "prompt"],
    ["0", "history-edit", "prompt"],
    ["1", "my-plugin", "prompt"],
    ["0", "my-plugin", "command"],
  ] as const)("switch %s, plugin %s: a line with more text is a %s", async (ux, pluginId, want) => {
    for (const line of ["/undo more text", "/rewind more text"]) {
      const h = harness(ux, pluginId)
      await dispatchCommandAndApply(h.deps, line)
      expect(h.ran).toEqual(want === "command" ? [line] : [])
      expect(h.echoed).toEqual(want === "command" ? [line] : [])
      expect(h.enqueued).toEqual(want === "command" ? [] : [[line, [], undefined, "user"]])
    }
  })

  it("does not touch the other commands", async () => {
    const h = harness()
    await dispatchCommandAndApply(h.deps, "/model x")
    await dispatchCommandAndApply(h.deps, "/history-edit undo 3 stop-turn")
    expect(h.ran).toEqual(["/model x", "/history-edit undo 3 stop-turn"])
    expect(h.enqueued).toEqual([])
  })
})
