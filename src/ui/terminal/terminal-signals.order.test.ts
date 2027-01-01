import { describe, expect, test } from "bun:test"

import { osc, setup, slotOf } from "../../test-utils/terminal-signals-bench.ts"

// iTerm2 removes `idle`, `working` and `blocked` when a directory comes.
describe("the status is the last of the two after a directory", () => {
  const A = osc(7, "file:///a")
  const B = osc(7, "file:///b")
  const STATES = ["idle", "working", "blocked", "done", "error"] as const
  const REMOVED = ["idle", "working", "blocked"] as const
  const KEPT = ["done", "error"] as const
  /** The status slot comes first, as in `ma-terminal-plugin`. */
  function both(state: string) {
    const s = setup()
    const status = slotOf(s, 7501)
    const directory = slotOf(s, 7)
    directory.write("file:///a")
    status.write(`state=${state}:app=x`)
    return { ...s, status, directory, record: osc(7501, `state=${state}:app=x`) }
  }

  test.each(STATES)("attach with %s: one record, after the directory", (state) => {
    const s = both(state)
    s.attach()
    expect(s.writes).toEqual([A + s.record])
  })

  test.each(REMOVED)("a new directory during %s: the record comes again", (state) => {
    const s = both(state)
    s.attach()
    s.writes.length = 0
    expect(s.directory.write("file:///b")).toBe(true)
    expect(s.writes).toEqual([B + s.record])
  })

  test.each(KEPT)("a new directory during %s: no second record", (state) => {
    const s = both(state)
    s.attach()
    s.writes.length = 0
    s.directory.write("file:///b")
    expect(s.writes).toEqual([B])
  })

  test.each(REMOVED)("SIGCONT during %s: one record, after the directory", (state) => {
    const s = both(state)
    s.attach()
    s.writes.length = 0
    s.events.emit("SIGCONT")
    expect(s.writes).toEqual([A + s.record])
  })

  test.each(KEPT)("SIGCONT during %s: no second record", (state) => {
    const s = both(state)
    s.attach()
    s.writes.length = 0
    s.events.emit("SIGCONT")
    expect(s.writes).toEqual([A])
  })

  test("SIGCONT with no directory: working comes again, and done does not", () => {
    const s = setup()
    const status = slotOf(s, 7501)
    s.attach()
    status.write("state=working")
    s.events.emit("SIGCONT")
    status.write("state=done")
    s.events.emit("SIGCONT")
    expect(s.writes).toEqual([
      osc(7501, "state=working"),
      osc(7501, "state=working"),
      osc(7501, "state=done"),
    ])
  })

  test("a new attach sends done again, because the detach removed it", () => {
    const s = both("done")
    s.attach()
    s.host.detach()
    s.writes.length = 0
    s.attach()
    expect(s.writes).toEqual([A + s.record])
  })

  test("the release of the directory also sends one", () => {
    const s = both("working")
    s.attach()
    s.writes.length = 0
    s.directory.release()
    expect(s.writes).toEqual([A, s.record])
  })

  test("the release of a directory slot that was never written sends nothing", () => {
    const s = setup()
    const status = slotOf(s, 7501)
    const directory = slotOf(s, 7)
    s.attach()
    status.write("state=working")
    directory.release()
    expect(s.writes).toEqual([osc(7501, "state=working")])
  })

  test("no record comes back after its clear", () => {
    const s = both("working")
    s.attach()
    s.writes.length = 0
    s.status.release()
    s.directory.write("file:///b")
    s.host.detach()
    expect(s.writes).toEqual([osc(7501, "state=clear"), B, A])

    const exit = both("working")
    exit.attach()
    exit.writes.length = 0
    exit.host.detach()
    expect(exit.writes).toEqual([osc(7501, "state=clear"), A])
  })

  test("before attach, after SIGHUP and with no status, a directory sends no record", () => {
    const s = both("working")
    s.directory.write("file:///b")
    expect(s.writes).toEqual([])
    s.attach()
    s.events.emit("SIGHUP")
    s.writes.length = 0
    s.directory.write("file:///a")
    expect(s.writes).toEqual([])

    const alone = setup()
    slotOf(alone, 7501)
    const directory = slotOf(alone, 7)
    alone.attach()
    directory.write("file:///b")
    expect(alone.writes).toEqual([B])
  })
})
