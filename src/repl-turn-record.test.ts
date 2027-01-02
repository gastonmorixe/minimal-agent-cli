/**
 * U-CLI-07: the stop of a running turn before a rewind or an undo (spec 5.8).
 * The guard, the abort reason, the turn record and the abort with `keepQueue`.
 *
 * @module repl-turn-record.test
 */

import { describe, expect, test } from "bun:test"
import { AbortBus, type AbortReason } from "./bus/abort-bus.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { createQueueHold } from "./repl-rewind-hold.ts"
import {
  createHistorySettled,
  type HistorySettled,
  putStoppedBack,
  REWIND_ABORT,
  REWIND_STOP_LIMIT_MS,
  type StoppedBack,
} from "./repl-rewind-stop.ts"
import { abortTurn, createTurnRecords, HistoryEditGuard } from "./repl-turn-record.ts"

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "")
const row = (text: string, extra: Partial<ReplQueueItem> = {}): ReplQueueItem => ({
  text,
  commitLines: [],
  ...extra,
})

/** A settle wait that the test controls. It records each limit. */
function fakeSettled(): HistorySettled & { limits: number[]; end(ok: boolean): void } {
  const limits: number[] = []
  let finish: ((ok: boolean) => void) | null = null
  return {
    limits,
    wait(ms) {
      limits.push(ms)
      return new Promise<boolean>((resolve) => {
        finish = resolve
      })
    },
    resolve() {
      finish?.(true)
    },
    end(ok) {
      finish?.(ok)
    },
  }
}

function guardWith(owns: { value: boolean }, abortResult = true) {
  const settled = fakeSettled()
  const aborts: number[] = []
  const back: StoppedBack[] = []
  const guard = new HistoryEditGuard({
    requestAbort: () => {
      aborts.push(aborts.length)
      return abortResult
    },
    turnOwnsHistory: () => owns.value,
    settled,
    stoppedBack: (b) => back.push(b),
  })
  return { guard, settled, aborts, back }
}

describe("HistoryEditGuard with no deps: the guard of today", () => {
  test("a commit line blocks the dequeue while it runs, and wakes the loop", async () => {
    const guard = new HistoryEditGuard()
    const seen: boolean[] = []
    let woke = 0
    await guard.dispatch(
      "/history-edit commit 17",
      async () => {
        seen.push(guard.active())
      },
      () => woke++,
    )
    expect(seen).toEqual([true])
    expect(guard.active()).toBe(false)
    expect(woke).toBe(1)
  })

  test("another line runs with no guard and no wake", async () => {
    const guard = new HistoryEditGuard()
    const seen: boolean[] = []
    let woke = 0
    for (const line of ["/history-edit", "/history-edit committed", "/loop 5m x", "/rewind"]) {
      await guard.dispatch(
        line,
        async () => {
          seen.push(guard.active())
        },
        () => woke++,
      )
    }
    expect(seen).toEqual([false, false, false, false])
    expect(woke).toBe(0)
  })

  test("a second commit while one runs does not run", async () => {
    const guard = new HistoryEditGuard()
    let inner = 0
    await guard.dispatch(
      "/history-edit commit 1",
      async () => {
        await guard.dispatch(
          "/history-edit commit 2",
          async () => {
            inner++
          },
          () => {},
        )
      },
      () => {},
    )
    expect(inner).toBe(0)
  })

  test("a `stop-turn` word with no deps stops nothing: the command runs at once", async () => {
    const guard = new HistoryEditGuard()
    let ran = 0
    await guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        ran++
      },
      () => {},
    )
    expect(ran).toBe(1)
  })

  test("prepare and apply work as before: memory changes only after the prepare", async () => {
    const guard = new HistoryEditGuard()
    const replaced: unknown[] = []
    const core = { replaceMessages: (m: unknown) => replaced.push(m) } as never
    expect(guard.apply()).toBe(false)
    expect(() => guard.prepare(false, core, [])).toThrow("No pending history edit")
    await guard.dispatch(
      "/history-edit commit 17",
      async () => {
        expect(() => guard.prepare(true, core, [])).toThrow("Wait for the current turn")
        expect(() => guard.prepare(false, undefined, [])).toThrow("unavailable")
        guard.prepare(false, core, [])
        expect(replaced).toEqual([])
        expect(guard.apply()).toBe(true)
        expect(guard.apply()).toBe(false)
      },
      () => {},
    )
    expect(replaced).toEqual([[]])
  })

  test("the guard releases when the command throws", async () => {
    const guard = new HistoryEditGuard()
    let woke = 0
    const run = guard.dispatch(
      "/history-edit commit 17",
      async () => {
        throw new Error("boom")
      },
      () => woke++,
    )
    await expect(run).rejects.toThrow("boom")
    expect(guard.active()).toBe(false)
    expect(woke).toBe(1)
  })
})

describe("HistoryEditGuard: undo and stop-turn (U-CLI-07)", () => {
  test("the guard takes an undo line", async () => {
    const { guard, aborts } = guardWith({ value: false })
    const seen: boolean[] = []
    let woke = 0
    await guard.dispatch(
      "/history-edit undo 17 sid-backup-02",
      async () => {
        seen.push(guard.active())
      },
      () => woke++,
    )
    expect(seen).toEqual([true])
    expect(woke).toBe(1)
    expect(aborts).toEqual([])
  })

  test("a commit with no stop-turn does not stop the turn, also while a turn runs", async () => {
    const { guard, aborts, settled } = guardWith({ value: true })
    let ran = 0
    await guard.dispatch(
      "/history-edit commit 17 stop",
      async () => {
        ran++
      },
      () => {},
    )
    expect(ran).toBe(1)
    expect(aborts).toEqual([])
    expect(settled.limits).toEqual([])
  })

  test("with stop-turn it sets the guard first, sends the abort, waits, then runs", async () => {
    const owns = { value: true }
    const { guard, aborts, settled } = guardWith(owns)
    const order: string[] = []
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        order.push(`run owns=${owns.value}`)
      },
      () => order.push("wake"),
    )
    await Bun.sleep(5)
    // The guard is set before the stop, so the loop takes no queued prompt.
    expect(guard.active()).toBe(true)
    expect(aborts).toEqual([0])
    expect(settled.limits).toEqual([REWIND_STOP_LIMIT_MS])
    expect(order).toEqual([])
    // The loop head: `turnOwnsHistory = false`, then `settled.resolve()`.
    owns.value = false
    settled.resolve()
    await done
    expect(order).toEqual(["run owns=false", "wake"])
    expect(guard.active()).toBe(false)
  })

  test("the limit is 10 s", () => {
    expect(REWIND_STOP_LIMIT_MS).toBe(10_000)
  })

  test("an undo with stop-turn stops the turn in the same way", async () => {
    const owns = { value: true }
    const { guard, aborts, settled } = guardWith(owns)
    let ran = 0
    const done = guard.dispatch(
      "/history-edit undo 17 stop-turn",
      async () => {
        ran++
      },
      () => {},
    )
    await Bun.sleep(5)
    expect(aborts).toEqual([0])
    expect(ran).toBe(0)
    settled.resolve()
    await done
    expect(ran).toBe(1)
  })

  test("it runs the command also after the limit", async () => {
    const { guard, settled } = guardWith({ value: true })
    let ran = 0
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        ran++
      },
      () => {},
    )
    await Bun.sleep(5)
    expect(ran).toBe(0)
    settled.end(false)
    await done
    expect(ran).toBe(1)
  })

  test("when the abort is refused the turn is already ending: it waits in the same way", async () => {
    const { guard, aborts, settled } = guardWith({ value: true }, false)
    let ran = 0
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        ran++
      },
      () => {},
    )
    await Bun.sleep(5)
    expect(aborts).toEqual([0])
    expect(settled.limits).toEqual([REWIND_STOP_LIMIT_MS])
    expect(ran).toBe(0)
    settled.resolve()
    await done
    expect(ran).toBe(1)
  })

  test("with stop-turn and no turn it sends no abort and does not wait", async () => {
    const { guard, aborts, settled } = guardWith({ value: false })
    let ran = 0
    await guard.dispatch(
      "/history-edit commit 17 stop stop-turn",
      async () => {
        ran++
      },
      () => {},
    )
    expect(ran).toBe(1)
    expect(aborts).toEqual([])
    expect(settled.limits).toEqual([])
  })

  test("with the real wait and the real bus: the command runs after the loop head", async () => {
    const bus = new AbortBus()
    const turns = createTurnRecords({ abortBus: bus, editor: {} })
    const settled = createHistorySettled()
    let owns = true
    const guard = new HistoryEditGuard({
      requestAbort: () => bus.requestAbort(REWIND_ABORT),
      turnOwnsHistory: () => owns,
      settled,
    })
    const turn = turns.open(row("running"))
    const order: string[] = []
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        order.push(`run owns=${owns}`)
      },
      () => {},
    )
    await Bun.sleep(5)
    expect(turn.aborted).toBe(true)
    expect(turn.rewindStop).toBe(true)
    expect(order).toEqual([])
    // The turn record closes first. The history is still owned: no run.
    turns.close(turn)
    await Bun.sleep(5)
    expect(order).toEqual([])
    owns = false
    settled.resolve()
    await done
    expect(order).toEqual(["run owns=false"])
  })
})

describe("the stopped prompt is kept until the act ends (spec 5.8 item 5)", () => {
  async function act(opts: {
    item: ReplQueueItem
    inFile: boolean
    ok: boolean
  }): Promise<StoppedBack[]> {
    const owns = { value: true }
    const { guard, settled, back } = guardWith(owns)
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        if (opts.ok) guard.actDone()
      },
      () => {},
    )
    await Bun.sleep(5)
    // The abort path of the loop, then the loop head.
    guard.stopped(opts.item, opts.inFile)
    expect(back).toEqual([])
    owns.value = false
    settled.resolve()
    await done
    return back
  }

  test("the act worked and the prompt is in the file: nothing goes back", async () => {
    const back = await act({ item: row("typed", { source: "user" }), inFile: true, ok: true })
    expect(back).toEqual([{ text: null, failed: false }])
  })

  test("the act worked and the prompt stopped before agent.run: the text goes back", async () => {
    const back = await act({ item: row("typed", { source: "user" }), inFile: false, ok: true })
    expect(back).toEqual([{ text: "typed", failed: false }])
  })

  test("the act failed: the text goes back and the model must get the stop mark", async () => {
    const back = await act({ item: row("typed", { source: "user" }), inFile: true, ok: false })
    expect(back).toEqual([{ text: "typed", failed: true }])
  })

  test("a stopped row that nobody typed never goes to the editor", async () => {
    const item = row("report", { source: "inject", injectSource: "subagent:A4" })
    expect(await act({ item, inFile: false, ok: false })).toEqual([{ text: null, failed: true }])
  })

  test("a turn that ends after the act ended (the 10 s limit): the text goes back at once", () => {
    const { guard, back } = guardWith({ value: false })
    guard.stopped(row("typed", { source: "user" }), true)
    expect(back).toEqual([{ text: "typed", failed: true, only: "mark" }])
  })

  test("the limit came first: the hold starts at the end of the act, not at the end of the turn", async () => {
    const { guard, settled, back } = guardWith({ value: true })
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {},
      () => {},
    )
    await Bun.sleep(5)
    settled.end(false)
    await done
    expect(back).toEqual([{ text: null, failed: true, only: "hold" }])
    guard.stopped(row("typed", { source: "user" }), true)
    expect(back.slice(1)).toEqual([{ text: "typed", failed: true, only: "mark" }])
  })

  test("an act with no stopped turn reports nothing", async () => {
    const { guard, back } = guardWith({ value: false })
    await guard.dispatch(
      "/history-edit commit 17",
      async () => {},
      () => {},
    )
    expect(back).toEqual([])
  })

  test("a report that throws does not stop the wake of the loop", async () => {
    const owns = { value: true }
    const settled = fakeSettled()
    const guard = new HistoryEditGuard({
      requestAbort: () => true,
      turnOwnsHistory: () => owns.value,
      settled,
      stoppedBack: () => {
        throw new Error("paint failed")
      },
    })
    let woke = 0
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {},
      () => woke++,
    )
    await Bun.sleep(5)
    guard.stopped(row("typed", { source: "user" }), true)
    settled.resolve()
    await done
    expect(woke).toBe(1)
    expect(guard.active()).toBe(false)
  })

  test("an apply of the old handler counts as an act that worked", async () => {
    const owns = { value: true }
    const { guard, settled, back } = guardWith(owns)
    const core = { replaceMessages: () => {} } as never
    const done = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {
        guard.prepare(owns.value, core, [])
        guard.apply()
      },
      () => {},
    )
    await Bun.sleep(5)
    guard.stopped(row("typed", { source: "user" }), true)
    owns.value = false
    settled.resolve()
    await done
    expect(back).toEqual([{ text: null, failed: false }])
  })

  test("the kept text does not go to a later act", async () => {
    const owns = { value: true }
    const { guard, settled, back } = guardWith(owns)
    const first = guard.dispatch(
      "/history-edit commit 17 stop-turn",
      async () => {},
      () => {},
    )
    await Bun.sleep(5)
    guard.stopped(row("typed", { source: "user" }), true)
    owns.value = false
    settled.resolve()
    await first
    await guard.dispatch(
      "/history-edit commit 18",
      async () => {
        guard.actDone()
      },
      () => {},
    )
    expect(back).toEqual([{ text: "typed", failed: true }])
  })

  test("putStoppedBack: a late turn does not hold a prompt that came after the act", () => {
    const hold = createQueueHold()
    const queue = [row("old", { source: "user" })]
    const log: string[] = []
    const deps = {
      queue,
      hold,
      editor: { setBuffer: (text: string) => log.push(`buffer:${text}`) },
      noteAborted: () => log.push("note"),
      persistQueue: () => {},
      renderDecoration: () => {},
    }
    putStoppedBack(deps, { text: null, failed: true, only: "hold" })
    expect(queue[0]?.held).toBe(true)
    expect(log).toEqual([])
    // The user sends a prompt: it ends the hold and goes first.
    hold.end(queue)
    queue.unshift(row("new", { source: "user" }))
    putStoppedBack(deps, { text: "stopped", failed: true, only: "mark" })
    expect(log).toEqual(["note", "buffer:stopped"])
    expect(hold.nextIndex(queue)).toBe(0)
    expect(queue.map((item) => item.text)).toEqual(["new", "old"])
  })

  test("putStoppedBack: a failed act holds the typed rows and tells the model", () => {
    const hold = createQueueHold()
    const queue = [row("a", { source: "user" }), row("r", { injectSource: "subagent:A4" })]
    const log: string[] = []
    const deps = {
      queue,
      hold,
      editor: {
        prependToSavedDraft: (text: string) => {
          log.push(`saved:${text}`)
          return true
        },
        setBuffer: (text: string) => log.push(`buffer:${text}`),
      },
      noteAborted: () => log.push("note"),
      persistQueue: () => log.push("persist"),
      renderDecoration: () => log.push("render"),
    }
    putStoppedBack(deps, { text: "typed", failed: true })
    expect(queue.map((q) => q.held === true)).toEqual([true, false])
    expect(log).toEqual(["note", "saved:typed", "persist", "render"])
  })

  test("putStoppedBack: an act that worked marks no row and writes no stop mark", () => {
    const hold = createQueueHold()
    const queue = [row("a", { source: "user" })]
    const log: string[] = []
    const deps = {
      queue,
      hold,
      editor: {
        prependToSavedDraft: () => false,
        buffer: () => ({ toString: () => "draft" }),
        setBuffer: (text: string) => log.push(`buffer:${text}`),
      },
      noteAborted: () => log.push("note"),
      persistQueue: () => log.push("persist"),
      renderDecoration: () => log.push("render"),
    }
    putStoppedBack(deps, { text: "typed", failed: false })
    expect(queue[0].held).toBeUndefined()
    // No panel holds a saved draft: the text goes before the draft of the editor.
    expect(log).toEqual(["buffer:typed\ndraft", "persist", "render"])
    log.length = 0
    putStoppedBack(deps, { text: null, failed: false })
    expect(log).toEqual(["persist", "render"])
  })
})

describe("the turn record: rewindStop", () => {
  const reasons: [AbortReason, boolean][] = [
    [REWIND_ABORT, true],
    [{ kind: "programmatic", tag: "mode-interrupt" }, false],
    [{ kind: "programmatic", tag: "other" }, false],
    [{ kind: "user-key", key: "Esc" }, false],
    [{ kind: "user-key", key: "Ctrl+C" }, false],
    [{ kind: "timeout", ms: 5 }, false],
  ]

  test("it is false for a turn with no abort", () => {
    const turns = createTurnRecords({ abortBus: new AbortBus(), editor: {} })
    const turn = turns.open(row("t"))
    expect(turn.rewindStop).toBe(false)
    expect(turn.aborted).toBe(false)
  })

  for (const [reason, want] of reasons) {
    test(`it is ${want} for the reason ${JSON.stringify(reason)}`, () => {
      const bus = new AbortBus()
      const turns = createTurnRecords({ abortBus: bus, editor: {} })
      const turn = turns.open(row("t"))
      expect(bus.requestAbort(reason)).toBe(true)
      expect(turn.aborted).toBe(true)
      expect(turn.rewindStop).toBe(want)
      expect(turn.modeInterrupt).toBe(
        reason.kind === "programmatic" && reason.tag === "mode-interrupt",
      )
    })
  }

  test("a rewind stop does not mark the next turn", () => {
    const bus = new AbortBus()
    const turns = createTurnRecords({ abortBus: bus, editor: {} })
    const a = turns.open(row("a"))
    bus.requestAbort(REWIND_ABORT)
    turns.close(a)
    const b = turns.open(row("b"))
    bus.requestAbort({ kind: "user-key", key: "Esc" })
    expect(a.rewindStop).toBe(true)
    expect(b.rewindStop).toBe(false)
  })
})

describe("abortTurn", () => {
  function make(queue: ReplQueueItem[], draft = "") {
    const log: string[] = []
    const written: string[] = []
    const deps = {
      queue,
      persistQueue: () => log.push("persist"),
      editor: {
        setBuffer: (text: string) => log.push(`buffer:${text}`),
        buffer: () => ({ toString: () => draft }),
      },
      compositor: { writeStream: (chunk: string) => written.push(chunk) },
      displayText: (text: string) => text,
      modeManager: null,
    }
    return { deps, log, written }
  }
  const mixed = (): ReplQueueItem[] => [
    row("typed 1", { source: "user" }),
    row("report", { source: "inject", injectSource: "subagent:A4" }),
    row("/model x", { kind: "command" }),
    row("typed 2"),
  ]

  test("as today: the stopped prompt, the typed rows and the draft go to the editor", () => {
    const queue = mixed()
    const { deps, log, written } = make(queue, "draft")
    let rolled = 0
    abortTurn(deps, row("stopped", { source: "user" }), () => rolled++)
    expect(rolled).toBe(1)
    expect(queue.map((q) => q.text)).toEqual(["report", "/model x"])
    expect(log).toEqual(["persist", "buffer:1. stopped\n2. typed 1\n3. typed 2\ndraft"])
    expect(strip(written.join(""))).toContain("stopped")
  })

  test("a held typed row goes to the editor too (spec 7.7 rule 7)", () => {
    const queue = [row("held", { source: "user", held: true }), row("report", { ownTurn: true })]
    const { deps, log } = make(queue)
    abortTurn(deps, row("r", { injectSource: "subagent:A4" }))
    expect(queue.map((q) => q.text)).toEqual(["report"])
    expect(log).toEqual(["persist", "buffer:held"])
  })

  test("with keepQueue nothing moves: no typed row and no stopped prompt (RW-108)", () => {
    const queue = mixed()
    const before = queue.map((q) => ({ ...q }))
    const { deps, log, written } = make(queue, "draft")
    let rolled = 0
    abortTurn(deps, row("stopped", { source: "user" }), () => rolled++, { keepQueue: true })
    expect(queue).toEqual(before)
    expect(log).toEqual([])
    // The struck echo and the rollback stay.
    expect(rolled).toBe(1)
    expect(strip(written.join(""))).toContain("stopped")
  })

  test("keepQueue false is the abort of today", () => {
    const queue = mixed()
    const { deps, log } = make(queue)
    abortTurn(deps, row("stopped", { source: "user" }), undefined, { keepQueue: false })
    expect(queue.map((q) => q.text)).toEqual(["report", "/model x"])
    expect(log).toEqual(["persist", "buffer:1. stopped\n2. typed 1\n3. typed 2"])
  })
})
