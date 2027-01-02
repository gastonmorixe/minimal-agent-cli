/**
 * `dispatchCommandAndApply`: the `source` tag that each enqueue path gives to
 * `prompt.submitted` (SPEC §6.1). An unhandled command line is `command`; an
 * expanded command or skill text is `expand`; the host `/continue` is `continue`.
 *
 * @module commands/dispatch-submit.test
 */

import { describe, expect, it } from "bun:test"
import type { CommandResult, PromptSource } from "@minimal-agent/core/plugin-api/types/plugin"
import { type DispatchSubmitDeps, dispatchCommandAndApply } from "./dispatch-submit.ts"

interface Enqueued {
  text: string
  commitLines: string[]
  submittedAt: Date | undefined
  source: PromptSource | undefined
  /** Only when the caller gave a queue position. */
  at?: number
}

function harness(result: CommandResult | null, ux: "0" | "1" = "1") {
  const enqueued: Enqueued[] = []
  const emitted: Array<{ event: string; payload: { prompt: string; token?: number } }> = []
  const notices: string[][] = []
  const deps: DispatchSubmitDeps = {
    loader: {
      dispatchCommand: async () => result,
      bus: () => ({ emit: (event, payload) => emitted.push({ event, payload }) }),
    },
    writeNoticeLines: (lines) => notices.push(lines),
    liveCols: () => 80,
    enqueuePrompt: (text, commitLines, submittedAt, source, _inject, at) =>
      enqueued.push({
        text,
        commitLines,
        submittedAt,
        source,
        ...(at === undefined ? {} : { at }),
      }),
    displayText: (text) => text,
    resolvePrompt: () => ({ prompt: "> ", continuationPrompt: "  " }),
    flushCommandLine: () => {},
    compactStream: {},
    env: { MINIMAL_AGENT_REWIND_UX: ux },
  }
  return { deps, enqueued, emitted, notices }
}

describe("dispatchCommandAndApply source tags", () => {
  it("an unhandled command line is queued with source 'command'", async () => {
    const h = harness(null)
    const at = new Date("2026-11-19T00:00:00Z")
    await dispatchCommandAndApply(h.deps, "/nope arg", ["❯ /nope arg"], at)
    expect(h.enqueued).toEqual([
      { text: "/nope arg", commitLines: ["❯ /nope arg"], submittedAt: at, source: "command" },
    ])
  })

  it("an expand result is queued with source 'expand' and the expanded text", async () => {
    const h = harness({ kind: "expand", prompt: "EXPANDED TEMPLATE" } as CommandResult)
    await dispatchCommandAndApply(h.deps, "/loop go", [])
    expect(h.enqueued).toEqual([
      { text: "EXPANDED TEMPLATE", commitLines: [], submittedAt: undefined, source: "expand" },
    ])
  })

  it.each(["/history-edit", "/history-edit commit"])("%s echoes a legacy edit", async (line) => {
    const h = harness({ kind: "expand", prompt: "EDITED" })
    await dispatchCommandAndApply(h.deps, line, [])
    expect(h.enqueued[0]?.commitLines).toEqual(["> EDITED"])
    expect(h.emitted).toEqual([{ event: "history.edit.expanded", payload: { prompt: "EDITED" } }])
  })

  it("queues the accepted edit once before acknowledging the review token", async () => {
    const prompt = "first\nsecond"
    const h = harness({ kind: "expand", prompt })
    const enqueue = h.deps.enqueuePrompt
    h.deps.enqueuePrompt = (...args) => {
      expect(h.emitted).toHaveLength(0)
      enqueue(...args)
    }
    await dispatchCommandAndApply(h.deps, "/history-edit commit 17", [])
    expect(h.enqueued).toEqual([
      {
        text: prompt,
        commitLines: ["> first", "  second"],
        submittedAt: undefined,
        source: "user",
        at: 0,
      },
    ])
    expect(h.emitted).toEqual([{ event: "history.edit.expanded", payload: { prompt, token: 17 } }])
  })

  it("with the switch off, queues the accepted edit as an expansion at the end", async () => {
    const h = harness({ kind: "expand", prompt: "EDITED" }, "0")
    const calls: unknown[][] = []
    h.deps.enqueuePrompt = (...args) => void calls.push(args)
    await dispatchCommandAndApply(h.deps, "/history-edit commit 17", [])
    expect(calls).toStrictEqual([["EDITED", ["> EDITED"], undefined, "expand"]])
  })

  it.each(["commit 17 stop-turn", "commit  17 stop stop-turn"])(
    "finds the token in '%s'",
    async (argv) => {
      const h = harness({ kind: "expand", prompt: "EDITED" })
      await dispatchCommandAndApply(h.deps, `/history-edit ${argv}`, [])
      expect(h.emitted).toEqual([
        { event: "history.edit.expanded", payload: { prompt: "EDITED", token: 17 } },
      ])
    },
  )

  it("a stop or an undo (result 'none') queues nothing", async () => {
    const h = harness({ kind: "none" })
    await dispatchCommandAndApply(h.deps, "/history-edit commit 17 stop", [])
    await dispatchCommandAndApply(h.deps, "/history-edit undo 18", [])
    expect(h.enqueued).toEqual([])
    expect(h.emitted).toEqual([])
  })

  it("a rejected rewind has no replacement or acknowledgement", async () => {
    const h = harness({ kind: "error", message: "stale" })
    await dispatchCommandAndApply(h.deps, "/history-edit commit 17", [])
    expect(h.enqueued).toEqual([])
    expect(h.emitted).toEqual([])
  })

  it("the registered /continue command (expand to '') is queued with source 'continue'", async () => {
    const h = harness({ kind: "expand", prompt: "" } as CommandResult)
    await dispatchCommandAndApply(h.deps, "/continue", [])
    expect(h.enqueued).toEqual([
      { text: "", commitLines: [], submittedAt: undefined, source: "continue" },
    ])
  })

  it("a notice result queues nothing", async () => {
    const h = harness({ kind: "notice", lines: ["hi"] } as CommandResult)
    await dispatchCommandAndApply(h.deps, "/info", [])
    expect(h.enqueued).toEqual([])
    expect(h.notices).toEqual([["hi"]])
  })
})
