/**
 * The hold of the typed queue rows (spec 7.7), the gate of a stale session
 * (spec 5.9) and the wait for the end of a stopped turn (spec 5.8).
 *
 * @module repl-rewind-hold.test
 */

import { describe, expect, test } from "bun:test"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { admitPrompt } from "./repl-prompt-inject.ts"
import { createQueueHold, createStaleGate, isTypedItem, staleBandText } from "./repl-rewind-hold.ts"
import { createHistorySettled, REWIND_ABORT } from "./repl-rewind-stop.ts"

const row = (extra: Partial<ReplQueueItem> = {}): ReplQueueItem => ({
  text: "hello",
  commitLines: [],
  ...extra,
})

const typed = (text: string): ReplQueueItem => row({ text, source: "user" })
const report = (text: string): ReplQueueItem =>
  row({ text, source: "inject", injectSource: "subagent:A4" })
const intercom = (text: string): ReplQueueItem =>
  row({ text, source: "inject", injectSource: "intercom", ownTurn: true })
const tick = (delivery: "latest" | "all", triggeredAt = 1_000): ReplQueueItem["schedule"] => ({
  id: "daily",
  instanceKey: "k1",
  delivery,
  triggeredAt,
})
const scheduled = (text: string, delivery: "latest" | "all" = "latest"): ReplQueueItem =>
  row({ text, source: "inject", injectSource: "cron:daily", schedule: tick(delivery) })
const slash = (text: string): ReplQueueItem => row({ text, kind: "command" })

const marks = (queue: readonly ReplQueueItem[]): boolean[] => queue.map((q) => q.held === true)
const texts = (queue: readonly ReplQueueItem[]): string[] => queue.map((q) => q.text)

test("isTypedItem has the rule of the queue restore", () => {
  expect(isTypedItem(row())).toBe(true)
  expect(isTypedItem(row({ source: "user" }))).toBe(true)
  expect(isTypedItem(row({ source: "command" }))).toBe(true)
  expect(isTypedItem(row({ source: "expand", commitLines: ["a"] }))).toBe(true)
  expect(isTypedItem(row({ source: "expand" }))).toBe(false)
  expect(isTypedItem(row({ source: "inject" }))).toBe(false)
  expect(isTypedItem(row({ source: "recovery" }))).toBe(false)
  expect(isTypedItem(row({ source: "continue" }))).toBe(false)
  expect(isTypedItem(row({ source: "user", injectSource: "intercom" }))).toBe(false)
  expect(isTypedItem(row({ kind: "command" }))).toBe(false)
  expect(isTypedItem(row({ ownTurn: true }))).toBe(false)
  expect(isTypedItem(scheduled("tick"))).toBe(false)
})

describe("start and end", () => {
  test("start marks only the typed rows of a mixed queue", () => {
    const hold = createQueueHold()
    const queue = [
      typed("a"),
      report("r"),
      intercom("i"),
      scheduled("s"),
      slash("/model x"),
      typed("b"),
    ]
    hold.start(queue)
    expect(marks(queue)).toEqual([true, false, false, false, false, true])
    // The rows keep their order and their text.
    expect(texts(queue)).toEqual(["a", "r", "i", "s", "/model x", "b"])
  })

  test("a row that is not typed never has the key `held`", () => {
    const hold = createQueueHold()
    const queue = [report("r"), scheduled("s", "all"), slash("/x")]
    hold.start(queue)
    for (const item of queue) expect("held" in item).toBe(false)
  })

  test("a second start marks a typed row that came in later (rule 8)", () => {
    const hold = createQueueHold()
    const queue = [typed("a")]
    hold.start(queue)
    queue.push(typed("b"))
    expect(marks(queue)).toEqual([true, false])
    hold.start(queue)
    expect(marks(queue)).toEqual([true, true])
  })

  test("end removes each mark, and the key goes away", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), report("r"), typed("b")]
    hold.start(queue)
    hold.end(queue)
    expect(marks(queue)).toEqual([false, false, false])
    for (const item of queue) expect("held" in item).toBe(false)
    expect(texts(queue)).toEqual(["a", "r", "b"])
  })

  test("start and end on an empty queue do nothing", () => {
    const hold = createQueueHold()
    const queue: ReplQueueItem[] = []
    hold.start(queue)
    hold.end(queue)
    expect(queue).toEqual([])
  })
})

describe("nextIndex: the loop head", () => {
  test("with no hold it is the first row, and -1 for an empty queue", () => {
    const hold = createQueueHold()
    expect(hold.nextIndex([])).toBe(-1)
    expect(hold.nextIndex([typed("a"), report("r")])).toBe(0)
  })

  test("it skips the marked rows, at each position", () => {
    const hold = createQueueHold()
    const cases: [ReplQueueItem[], number][] = [
      [[typed("a"), report("r")], 1],
      [[report("r"), typed("a")], 0],
      [[typed("a"), typed("b"), scheduled("s"), report("r")], 2],
      [[typed("a"), intercom("i"), typed("b")], 1],
      [[typed("a"), slash("/model x"), typed("b")], 1],
    ]
    for (const [queue, want] of cases) {
      hold.start(queue)
      expect(hold.nextIndex(queue)).toBe(want)
    }
  })

  test("with only marked rows it is -1, so the loop waits and does not spin", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), typed("b")]
    hold.start(queue)
    expect(hold.nextIndex(queue)).toBe(-1)
  })

  test("a delivered report or scheduled prompt does not end the hold (RW-157)", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), report("r"), typed("b"), scheduled("s"), intercom("i")]
    hold.start(queue)
    const order: string[] = []
    // The loop of WP-L6: take the first row with no mark until none is left.
    for (let i = hold.nextIndex(queue); i >= 0; i = hold.nextIndex(queue)) {
      order.push(queue.splice(i, 1)[0].text)
    }
    expect(order).toEqual(["r", "s", "i"])
    expect(texts(queue)).toEqual(["a", "b"])
    expect(marks(queue)).toEqual([true, true])
    expect(hold.nextIndex(queue)).toBe(-1)
  })

  test("a row that comes in a hold runs, when it is not typed", () => {
    const hold = createQueueHold()
    const queue = [typed("a")]
    hold.start(queue)
    admitPrompt(queue, report("late"))
    expect(hold.nextIndex(queue)).toBe(1)
  })

  test("a `latest` tick that replaces a pending row is never held", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), scheduled("first")]
    hold.start(queue)
    const next = row({
      text: "second",
      source: "inject",
      injectSource: "cron:daily",
      schedule: tick("latest", 2_000),
    })
    expect(admitPrompt(queue, next)).toBe(false)
    expect(queue).toHaveLength(2)
    expect(queue[1].text).toBe("second")
    expect(queue[1].schedule?.coalescedCount).toBe(1)
    expect(queue[1].held).toBeUndefined()
    // A new act in the hold does not mark it.
    hold.start(queue)
    expect(marks(queue)).toEqual([true, false])
    expect(hold.nextIndex(queue)).toBe(1)
  })

  test("each `all` tick adds a row, and each one is delivered", () => {
    const hold = createQueueHold()
    const queue = [typed("a")]
    hold.start(queue)
    admitPrompt(queue, scheduled("t1", "all"))
    admitPrompt(queue, scheduled("t2", "all"))
    expect(queue).toHaveLength(3)
    expect(hold.nextIndex(queue)).toBe(1)
    queue.splice(1, 1)
    expect(hold.nextIndex(queue)).toBe(1)
    queue.splice(1, 1)
    expect(hold.nextIndex(queue)).toBe(-1)
  })
})

describe("the end of the hold: the next prompt of the user", () => {
  test("the prompt goes to position 0 and the held rows follow in their old order", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), report("r"), typed("b")]
    hold.start(queue)
    // What `enqueuePrompt` of WP-L6 does for the source `user` with no inject.
    hold.end(queue)
    admitPrompt(queue, typed("new"), 0)
    expect(texts(queue)).toEqual(["new", "a", "r", "b"])
    expect(hold.nextIndex(queue)).toBe(0)
    expect(hold.bandText(queue, 80)).toBeNull()
  })
})

describe("takeable: the mid-turn drain", () => {
  test("with no hold it takes the leading rows of one origin group", () => {
    const hold = createQueueHold()
    expect(hold.takeable([], 5)).toBe(0)
    expect(hold.takeable([typed("a"), typed("b")], 2)).toBe(2)
    expect(hold.takeable([typed("a"), typed("b"), report("r")], 3)).toBe(2)
    expect(hold.takeable([report("r"), scheduled("s"), typed("a")], 3)).toBe(2)
    expect(hold.takeable([report("r"), typed("a"), report("q")], 3)).toBe(1)
  })

  test("it takes `n` rows maximum", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), typed("b"), typed("c")]
    expect(hold.takeable(queue, 2)).toBe(2)
    expect(hold.takeable(queue, 0)).toBe(0)
    expect(hold.takeable(queue, -1)).toBe(0)
    expect(hold.takeable(queue, 9)).toBe(3)
  })

  test("it stops at a marked row", () => {
    const hold = createQueueHold()
    const first = [typed("a"), report("r")]
    hold.start(first)
    expect(hold.takeable(first, 2)).toBe(0)
    const later = [report("r"), scheduled("s"), typed("a"), report("q")]
    hold.start(later)
    expect(hold.takeable(later, 4)).toBe(2)
  })

  test("a typed row that came in the hold is not in the group of a report", () => {
    const hold = createQueueHold()
    const queue = [typed("a")]
    hold.start(queue)
    queue.splice(0, 0, report("r"), scheduled("s", "all"))
    queue.push(typed("new, no mark"))
    // r and s are one group. Then the marked row stops the count.
    expect(hold.takeable(queue, 4)).toBe(2)
    queue.splice(2, 1)
    // With no marked row between them, the change of group stops it.
    expect(hold.takeable(queue, 4)).toBe(2)
  })

  test("the group is the origin of the record: an expansion does not join a report", () => {
    const hold = createQueueHold()
    // A command expansion with no echo lines is not held, but its record is `expand`.
    const expansion = row({ text: "expanded", source: "expand" })
    expect(isTypedItem(expansion)).toBe(false)
    expect(hold.takeable([report("r"), expansion], 2)).toBe(1)
    expect(hold.takeable([expansion, report("r")], 2)).toBe(1)
    expect(hold.takeable([expansion, typed("a"), row({ text: "old file" })], 3)).toBe(3)
    const other = [row({ text: "again", source: "recovery" }), report("r"), typed("a")]
    expect(hold.takeable(other, 3)).toBe(2)
  })

  test("it stops before a slash line and before an `ownTurn` row", () => {
    const hold = createQueueHold()
    expect(hold.takeable([report("r"), slash("/model x")], 2)).toBe(1)
    expect(hold.takeable([report("r"), intercom("i")], 2)).toBe(1)
    expect(hold.takeable([slash("/model x"), typed("a")], 2)).toBe(0)
    expect(hold.takeable([intercom("i")], 1)).toBe(0)
  })
})

describe("bandText: the text H1", () => {
  test("null with no marked row", () => {
    const hold = createQueueHold()
    expect(hold.bandText([], 80)).toBeNull()
    expect(hold.bandText([typed("a"), report("r")], 80)).toBeNull()
  })

  test("the count is the count of marked rows, with the singular for one", () => {
    const hold = createQueueHold()
    const one = [report("r"), typed("a"), scheduled("s")]
    hold.start(one)
    expect(hold.bandText(one, 80)).toBe("1 typed prompt held until your next prompt")
    const two = [typed("a"), report("r"), typed("b"), slash("/x")]
    hold.start(two)
    expect(hold.bandText(two, 120)).toBe("2 typed prompts held until your next prompt")
  })

  test("the short form under 60 columns", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), typed("b")]
    hold.start(queue)
    expect(hold.bandText(queue, 60)).toBe("2 typed prompts held until your next prompt")
    expect(hold.bandText(queue, 59)).toBe("2 held until your next prompt")
    expect(hold.bandText(queue, 20)).toBe("2 held until your next prompt")
    const one = [typed("a")]
    hold.start(one)
    expect(hold.bandText(one, 50)).toBe("1 held until your next prompt")
  })

  test("the count goes down only when a marked row leaves the queue", () => {
    const hold = createQueueHold()
    const queue = [typed("a"), report("r"), typed("b")]
    hold.start(queue)
    queue.splice(1, 1)
    expect(hold.bandText(queue, 80)).toBe("2 typed prompts held until your next prompt")
    queue.splice(0, 1)
    expect(hold.bandText(queue, 80)).toBe("1 typed prompt held until your next prompt")
    hold.end(queue)
    expect(hold.bandText(queue, 80)).toBeNull()
  })
})

describe("the stale gate", () => {
  const E5 =
    "\u26A0 Another process rewound this session. Your text is kept. Resume the session to go on."

  test("it does not block while the session file is the same file", () => {
    const gate = createStaleGate(() => false)
    expect(gate.blocked()).toBe(false)
    expect(gate.notice()).toBeNull()
  })

  test("it blocks when the store is stale, and gives E5 one time", () => {
    let stale = false
    const gate = createStaleGate(() => stale)
    expect(gate.blocked()).toBe(false)
    stale = true
    expect(gate.blocked()).toBe(true)
    expect(gate.notice()).toBe(E5)
    expect(gate.notice()).toBeNull()
    expect(gate.blocked()).toBe(true)
    expect(gate.notice()).toBeNull()
  })

  test("notice reads the store by itself", () => {
    const gate = createStaleGate(() => true)
    expect(gate.notice()).toBe(E5)
    expect(gate.notice()).toBeNull()
  })

  test("it knows the core error by its code, also as a cause", () => {
    const gate = createStaleGate(() => false)
    const core = Object.assign(new Error("replaced"), { code: "rewound_elsewhere" })
    expect(gate.isStaleError(core)).toBe(true)
    expect(gate.isStaleError(new Error("turn failed", { cause: core }))).toBe(true)
    expect(gate.isStaleError({ code: "rewound_elsewhere" })).toBe(true)
    expect(gate.isStaleError(new Error("x"))).toBe(false)
    expect(gate.isStaleError(Object.assign(new Error("x"), { code: "busy" }))).toBe(false)
    expect(gate.isStaleError(null)).toBe(false)
    expect(gate.isStaleError("rewound_elsewhere")).toBe(false)
  })

  test("a stale error blocks the gate and makes the notice ready", () => {
    const gate = createStaleGate(() => false)
    expect(gate.isStaleError(new Error("x"))).toBe(false)
    expect(gate.blocked()).toBe(false)
    expect(gate.isStaleError({ code: "rewound_elsewhere" })).toBe(true)
    expect(gate.blocked()).toBe(true)
    expect(gate.notice()).toBe(E5)
    expect(gate.notice()).toBeNull()
  })

  test("a store that throws does not block: the loop must not stall on an unknown fault", () => {
    const gate = createStaleGate(() => {
      throw new Error("stat failed")
    })
    expect(gate.blocked()).toBe(false)
    expect(gate.notice()).toBeNull()
  })

  test("the band line of E5 has the count of rows that wait", () => {
    expect(staleBandText(1)).toBe("\u26A0 1 prompt not sent: another process rewound this session")
    expect(staleBandText(3)).toBe("\u26A0 3 prompts not sent: another process rewound this session")
  })
})

describe("the wait for the end of the stopped turn", () => {
  test("REWIND_ABORT is a programmatic abort with the tag rewind", () => {
    expect(REWIND_ABORT).toEqual({ kind: "programmatic", tag: "rewind" })
  })

  test("wait gives true only after resolve", async () => {
    const settled = createHistorySettled()
    let result: boolean | null = null
    const wait = settled.wait(10_000).then((ok) => {
      result = ok
    })
    await Bun.sleep(5)
    expect(result).toBeNull()
    settled.resolve()
    await wait
    expect(result as boolean | null).toBe(true)
  })

  test("wait gives false at the limit", async () => {
    const settled = createHistorySettled()
    const started = Date.now()
    expect(await settled.wait(20)).toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(15)
  })

  test("a resolve before the wait does not count: the wait is for the next loop head", async () => {
    const settled = createHistorySettled()
    settled.resolve()
    expect(await settled.wait(20)).toBe(false)
  })

  test("one resolve ends each open wait, and a late resolve does nothing", async () => {
    const settled = createHistorySettled()
    const both = Promise.all([settled.wait(10_000), settled.wait(10_000)])
    settled.resolve()
    expect(await both).toEqual([true, true])
    settled.resolve()
    const late = settled.wait(20)
    expect(await late).toBe(false)
    settled.resolve()
  })
})
