import { describe, expect, test } from "bun:test"
import { createRewindHost, isRewindCommandLine, pendingRewindNote } from "./repl-rewind.ts"
import { createQueueHold } from "./repl-rewind-hold.ts"

// WP-L4 replaces this file with the cases of the real host.
describe("wave 0 stubs", () => {
  test("the host refuses each act, so nothing is written", async () => {
    const printed: string[][] = []
    const host = createRewindHost({
      queue: [],
      persistQueue: () => {},
      renderDecoration: () => {},
      columns: () => 80,
      writeBlock: (lines) => printed.push(lines),
      core: () => undefined,
      busy: () => null,
      hold: createQueueHold(),
    })
    let code: unknown
    try {
      host.beforeWrite({ kind: "rewind" })
    } catch (error) {
      code = (error as { code?: unknown }).code
    }
    expect(code).toBe("busy")
    host.setMarker({ title: "Rewound", rows: [] })
    expect(await host.afterWrite({ kind: "undo", mode: "stop", modelMessages: [] })).toBe(false)
    expect(printed).toEqual([])
  })

  test("no line is a rewind command and no note waits", () => {
    expect(isRewindCommandLine("/undo")).toBeNull()
    expect(pendingRewindNote([{ kind: "history_edit" }])).toBeNull()
  })
})
