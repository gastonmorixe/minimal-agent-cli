import { describe, expect, test } from "bun:test"
import type { AgentCore } from "@minimal-agent/core/sdk/agent-core"
import type { Message } from "@minimal-agent/core/sdk/messages"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import {
  createRewindHost,
  isRewindCommandLine,
  pendingRewindNote,
  type RewindHostDeps,
} from "./repl-rewind.ts"
import type { RewindMarkerData } from "./ui/rewind-panel-types.ts"

const NOTE = "The user went back to prompt 6. (rewind at 11:20:07)"
const marker: RewindMarkerData = {
  title: "↶ Rewound to prompt 6 of 9 · 11:20",
  rows: [{ label: "Stays", text: "6 edited files, as they are now. The model is told." }],
  tail: "/undo brings the chat back",
  note: NOTE,
}
const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "kept" }] }]

function harness(over: Partial<RewindHostDeps> = {}) {
  const queue: ReplQueueItem[] = [
    { text: "then update the changelog", commitLines: [] },
    { text: "a report", commitLines: [], injectSource: "subagent:A4" },
  ]
  const order: string[] = []
  const replaced: Message[][] = []
  const printed: string[][] = []
  const context: unknown[] = []
  const held: ReplQueueItem[][] = []
  const core = {
    replaceMessages: (next: Message[]) => {
      order.push("replace")
      replaced.push(next)
    },
    addSessionContext: (lines: unknown) => {
      order.push("note")
      context.push(lines)
    },
  } as unknown as AgentCore
  const host = createRewindHost({
    queue,
    persistQueue: () => order.push("persist"),
    renderDecoration: () => order.push("band"),
    columns: () => 120,
    writeBlock: (lines) => {
      order.push("print")
      printed.push(lines.map((line) => Bun.stripANSI(line)))
    },
    core: () => core,
    busy: () => null,
    hold: {
      start: (rows) => {
        order.push("hold")
        held.push(rows)
      },
      end: () => {},
      nextIndex: () => -1,
      takeable: () => 0,
      bandText: () => null,
    },
    ...over,
  })
  return { host, queue, order, replaced, printed, context, held }
}

const codeOf = (run: () => void): unknown => {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    return (error as { code?: unknown }).code
  }
  return "no throw"
}

describe("beforeWrite", () => {
  test("refuses with the code of the owner of the history", () => {
    const code = (busy: "turn" | "compacting" | null) =>
      codeOf(() => harness({ busy: () => busy }).host.beforeWrite({ kind: "rewind" }))
    expect(code("turn")).toBe("busy")
    expect(code("compacting")).toBe("compacting")
    expect(code(null)).toBe("no throw")
  })

  test("refuses when no core can take the new messages", () => {
    const { host } = harness({ core: () => undefined })
    expect(codeOf(() => host.beforeWrite({ kind: "undo" }))).toBe("busy")
  })
})

describe("afterWrite", () => {
  test("a send: replaces the messages, keeps the queue, prints one marker, adds one note", async () => {
    const h = harness()
    const before = structuredClone(h.queue)
    h.host.setMarker(marker)
    const cut = await h.host.afterWrite({ kind: "rewind", mode: "send", modelMessages: messages })
    expect(cut).toBe(false)
    expect(h.replaced).toEqual([messages])
    expect(h.queue).toEqual(before)
    expect(h.printed).toEqual([
      [
        "↶ Rewound to prompt 6 of 9 · 11:20",
        "┊ Stays      6 edited files, as they are now. The model is told.",
        "╰ /undo brings the chat back",
      ],
    ])
    expect(h.context).toEqual([[{ text: NOTE, position: "after" }]])
    expect(h.held).toEqual([])
    expect(h.order[0]).toBe("replace")
  })

  test("a stop and an undo start the hold before the queue is saved and painted", async () => {
    for (const act of [
      { kind: "rewind", mode: "stop" },
      { kind: "undo", mode: "stop" },
      { kind: "undo", mode: "send" },
    ] as const) {
      const h = harness()
      h.host.setMarker(marker)
      await h.host.afterWrite({ ...act, modelMessages: messages })
      expect(h.held).toHaveLength(1)
      expect(h.held[0]).toBe(h.queue)
      expect(h.order.indexOf("hold")).toBeLessThan(h.order.indexOf("persist"))
      expect(h.order.indexOf("hold")).toBeLessThan(h.order.indexOf("band"))
    }
  })

  test("the marker data is used one time", async () => {
    const h = harness()
    h.host.setMarker(marker)
    await h.host.afterWrite({ kind: "rewind", mode: "send", modelMessages: messages })
    await h.host.afterWrite({ kind: "rewind", mode: "send", modelMessages: messages })
    expect(h.printed).toHaveLength(2)
    expect(h.printed[1]?.[0]).toBe("↶ Conversation rewound")
    expect(h.context).toHaveLength(1)
  })

  test("with no marker data it prints the 4 lines of today, with no note", async () => {
    const h = harness()
    h.host.setMarker(marker)
    h.host.setMarker(null)
    // Core gives the full result of the act. The contract type names only 3 fields.
    const done = {
      kind: "rewind",
      mode: "send",
      modelMessages: messages,
      removedChatId: "s-backup-01",
      removedRecords: 1,
    } as const
    await h.host.afterWrite({ ...done, modelMessages: messages })
    expect(h.printed).toEqual([
      [
        "↶ Conversation rewound",
        "  Original conversation timeline backup: s-backup-01",
        "  Resume it with: --resume s-backup-01",
        "  Dropped 1 future record.",
      ],
    ])
    expect(h.context).toEqual([])
  })

  test("a note with no time gets the time of the act", async () => {
    const h = harness()
    h.host.setMarker({ ...marker, note: "The user brought back prompts 6 to 9." })
    await h.host.afterWrite({ kind: "undo", mode: "stop", modelMessages: messages })
    expect(JSON.stringify(h.context)).toMatch(
      /The user brought back prompts 6 to 9\. \(undo at \d\d:\d\d:\d\d\)"/,
    )
  })

  test("a failed save or paint does not stop the marker, the note or the hold", async () => {
    const fail = (): never => {
      throw new Error("disk full")
    }
    const h = harness({ persistQueue: fail, renderDecoration: fail })
    h.host.setMarker(marker)
    const cut = await h.host.afterWrite({ kind: "rewind", mode: "stop", modelMessages: messages })
    expect(cut).toBe(false)
    expect(h.printed).toHaveLength(1)
    expect(h.context).toHaveLength(1)
    expect(h.held).toHaveLength(1)
  })

  test("a failed print does not lose the note", async () => {
    const h = harness({
      writeBlock: () => {
        throw new Error("closed")
      },
    })
    h.host.setMarker(marker)
    await h.host.afterWrite({ kind: "rewind", mode: "send", modelMessages: messages })
    expect(h.context).toHaveLength(1)
  })
})

describe("isRewindCommandLine", () => {
  test.each([
    ["/undo", "undo"],
    ["/rewind", "rewind"],
    ["/undo   ", "undo"],
    ["/rewind \n", "rewind"],
    ["/undo the last change", "not-whole"],
    ["/rewind 6", "not-whole"],
    [" /undo", null],
    ["explain /undo", null],
    ["fix this /rewind", null],
    ["see docs/undo", null],
    ["/undone", null],
    ["/history-edit commit 1", null],
    ["", null],
  ] as const)("%j gives %p", (text, want) => {
    expect(isRewindCommandLine(text)).toBe(want)
  })
})

describe("pendingRewindNote", () => {
  const ts = new Date(2027, 0, 1, 11, 20, 7).toISOString()
  const note = { firstRemoved: 6, lastRemoved: 9, filesThatStay: [], text: NOTE }
  const edit = { kind: "history_edit", ts, mode: "stop", notePending: note }
  const user = { kind: "user", ts, content: "x" }

  test("gives the note when no reply comes after it, also after a user record", () => {
    expect(pendingRewindNote([edit, user])).toBe(NOTE)
    expect(pendingRewindNote([edit, user, { kind: "user_rollback", ts }])).toBe(NOTE)
    expect(pendingRewindNote([user, edit])).toBe(NOTE)
    expect(pendingRewindNote([user, edit, { kind: "attach", ts }, { kind: "meta" }])).toBe(NOTE)
    expect(pendingRewindNote([{ ...edit, kind: "history_restore" }])).toBe(NOTE)
  })

  test("adds the time of the record to a note with no time", () => {
    const old = { ...edit, notePending: { ...note, text: "The user went back." } }
    expect(pendingRewindNote([old])).toBe("The user went back. (rewind at 11:20:07)")
  })

  test("gives null after a reply, with no note, and for bad data", () => {
    expect(pendingRewindNote([edit, user, { kind: "assistant", ts }])).toBeNull()
    expect(pendingRewindNote([{ kind: "history_edit", ts }])).toBeNull()
    expect(pendingRewindNote([{ ...edit, notePending: { firstRemoved: 1 } }])).toBeNull()
    expect(pendingRewindNote([edit, { kind: "history_edit", ts }])).toBeNull()
    expect(pendingRewindNote([null, 3, "x"])).toBeNull()
    expect(pendingRewindNote([])).toBeNull()
  })
})
