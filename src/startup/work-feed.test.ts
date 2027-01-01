/**
 * The four rules of the work feed, with a fake editor and a fake core. The
 * paths of the real REPL loop are in `repl-live-area.work-feed.test.ts`.
 *
 * @module startup/work-feed.test
 */

import { describe, expect, it } from "bun:test"
import type { WorkDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"
import { attachWorkFeed, type WorkFeedDeps } from "./work-feed.ts"

/** The methods are on the prototype, as in `EditorController`. */
class FakeEditor {
  constructor(private readonly log: string[]) {}
  notifyTurnStart(): void {
    this.log.push("editor:start")
  }
  notifyTurnEnd(): void {
    this.log.push("editor:end")
  }
}

/** A core that holds a compact until the test ends it. */
function fakeCore() {
  let waiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = []
  const settle = (fn: (w: (typeof waiters)[number]) => void) => {
    core.compacting = false
    const list = waiters
    waiters = []
    for (const w of list) fn(w)
  }
  const core = {
    compacting: false,
    whenCompactIdle: () =>
      new Promise<void>((resolve, reject) => {
        waiters.push({ resolve, reject })
      }),
    finish: () => settle((w) => w.resolve()),
    fail: () => settle((w) => w.reject(new Error("compact"))),
    waiting: () => waiters.length,
  }
  return core
}

function make(over: Partial<WorkFeedDeps> = {}) {
  const log: string[] = []
  const sent: WorkDidChangePayload[] = []
  const editor = new FakeEditor(log)
  const core = fakeCore()
  const dispose = attachWorkFeed({
    editor,
    emit: (p) => {
      sent.push(p)
      log.push(`${p.state}:${p.workId}`)
    },
    core: () => core,
    sid: () => "sid-1",
    ...over,
  })
  return { log, sent, editor, core, dispose }
}

const flush = () => Bun.sleep(0)

describe("attachWorkFeed: starts and ends", () => {
  it("calls the editor first, then emits one active and one idle with one workId", () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    expect(t.log).toEqual(["editor:start", "active:1", "editor:end", "idle:1"])
    expect(t.sent).toEqual([
      { sid: "sid-1", state: "active", workId: 1 },
      { sid: "sid-1", state: "idle", workId: 1 },
    ])
  })

  it("emits only on 0 to 1 and on 1 to 0 for nested work", () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    expect(t.sent.map((p) => p.state)).toEqual(["active"])
    t.editor.notifyTurnEnd()
    expect(t.sent.map((p) => p.state)).toEqual(["active", "idle"])
  })

  it("ignores an extra end, and the next start still counts from 0", () => {
    const t = make()
    t.editor.notifyTurnEnd()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    t.editor.notifyTurnEnd()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    expect(t.sent.map((p) => `${p.state}:${p.workId}`)).toEqual([
      "active:1",
      "idle:1",
      "active:2",
      "idle:2",
    ])
  })
})

describe("attachWorkFeed: the feed never throws", () => {
  it("an emit that throws does not reach the caller, and the count stays correct", () => {
    const states: string[] = []
    const t = make({
      emit: (p) => {
        states.push(`${p.state}:${p.workId}`)
        throw new Error("bus")
      },
    })
    expect(() => t.editor.notifyTurnStart()).not.toThrow()
    expect(() => t.editor.notifyTurnEnd()).not.toThrow()
    expect(t.log).toEqual(["editor:start", "editor:end"])
    expect(states).toEqual(["active:1", "idle:1"])
  })

  it("a sid that throws gives null", () => {
    const t = make({
      sid: () => {
        throw new Error("sid")
      },
    })
    t.editor.notifyTurnStart()
    expect(t.sent).toEqual([{ sid: null, state: "active", workId: 1 }])
  })

  it("a core that throws, or no core, still gives the idle", () => {
    for (const core of [
      () => null,
      () => {
        throw new Error("core")
      },
      () => ({
        compacting: true,
        whenCompactIdle: () => {
          throw new Error("wait")
        },
      }),
    ]) {
      const t = make({ core })
      t.editor.notifyTurnStart()
      expect(() => t.editor.notifyTurnEnd()).not.toThrow()
      expect(t.sent.map((p) => p.state)).toEqual(["active", "idle"])
    }
  })
})

describe("attachWorkFeed: a compact that core holds at the end of a turn", () => {
  it("holds the idle until the compact ends", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    await flush()
    expect(t.sent.map((p) => p.state)).toEqual(["active"])
    t.core.finish()
    await flush()
    expect(t.sent.map((p) => `${p.state}:${p.workId}`)).toEqual(["active:1", "idle:1"])
  })

  it("a wait that rejects still gives the idle", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    t.core.fail()
    await flush()
    expect(t.sent.map((p) => p.state)).toEqual(["active", "idle"])
  })

  it("new work before the compact ends stays in the same work, with one idle", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    t.editor.notifyTurnStart()
    t.core.finish()
    await flush()
    // The count is 1, so the end of the compact is not the end of the work.
    expect(t.sent.map((p) => p.state)).toEqual(["active"])
    t.editor.notifyTurnEnd()
    await flush()
    expect(t.sent.map((p) => `${p.state}:${p.workId}`)).toEqual(["active:1", "idle:1"])
  })

  it("two waits on one compact give one idle", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    expect(t.core.waiting()).toBe(2)
    t.core.finish()
    await flush()
    expect(t.sent.map((p) => p.state)).toEqual(["active", "idle"])
  })

  it("a late wait of old work does not end new work", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    // The next end sees no compact, so it ends work 1 before the wait resolves.
    t.core.compacting = false
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    // Work 2 waits for a second compact when the wait of work 1 resolves.
    t.editor.notifyTurnStart()
    let end: () => void = () => {}
    t.core.compacting = true
    t.core.whenCompactIdle = () =>
      new Promise<void>((resolve) => {
        end = resolve
      })
    t.editor.notifyTurnEnd()
    t.core.finish()
    await flush()
    expect(t.sent.map((p) => `${p.state}:${p.workId}`)).toEqual(["active:1", "idle:1", "active:2"])
    end()
    await flush()
    expect(t.sent.at(-1)).toEqual({ sid: "sid-1", state: "idle", workId: 2 })
  })
})

describe("attachWorkFeed: dispose", () => {
  it("emits idle for open work, one time, and restores the editor", () => {
    const t = make()
    t.editor.notifyTurnStart()
    expect(Object.hasOwn(t.editor, "notifyTurnStart")).toBe(true)
    t.dispose()
    t.dispose()
    expect(t.sent.map((p) => `${p.state}:${p.workId}`)).toEqual(["active:1", "idle:1"])
    expect(Object.hasOwn(t.editor, "notifyTurnStart")).toBe(false)
    expect(Object.hasOwn(t.editor, "notifyTurnEnd")).toBe(false)
    t.editor.notifyTurnStart()
    t.editor.notifyTurnEnd()
    expect(t.sent).toHaveLength(2)
    expect(t.log.slice(-2)).toEqual(["editor:start", "editor:end"])
  })

  it("emits nothing when no work is open", () => {
    const t = make()
    t.dispose()
    expect(t.sent).toEqual([])
  })

  it("during a held compact it emits the idle at once, and no second idle later", async () => {
    const t = make()
    t.editor.notifyTurnStart()
    t.core.compacting = true
    t.editor.notifyTurnEnd()
    t.dispose()
    expect(t.sent.map((p) => p.state)).toEqual(["active", "idle"])
    t.core.finish()
    await flush()
    expect(t.sent).toHaveLength(2)
  })

  it("keeps a wrapper that came later, and then only passes the calls on", () => {
    const t = make()
    const ours = t.editor.notifyTurnStart.bind(t.editor)
    let later = 0
    t.editor.notifyTurnStart = () => {
      later++
      ours()
    }
    t.dispose()
    t.editor.notifyTurnStart()
    expect(later).toBe(1)
    expect(t.log).toEqual(["editor:start"])
    expect(t.sent).toEqual([])
  })
})
