/**
 * Spec 5.8 item 12 (RW-165): with the rewind switch on, a `rewind`, `undo` or
 * `history-edit` line of the user never goes into the prompt queue. With the
 * switch off, it waits in the queue, as before the rewind work. The same line
 * from an inject or a schedule is refused with one notice in both cases.
 *
 * @module repl-compact-wiring.rewind.test
 */

import { describe, expect, it } from "bun:test"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { AbortBus } from "./bus/abort-bus.ts"
import type { InjectMeta } from "./commands/dispatch-submit.ts"
import { createCompactWiring, type ReplQueueItem } from "./repl-compact-wiring.ts"

const NAMES = ["rewind", "undo", "history-edit"] as const

interface SetupOptions {
  turnOpening?: boolean
  registered?: readonly string[]
  /** The rewind switch. The default is on. */
  ux?: boolean
}

function setup(opts: SetupOptions = {}) {
  const queue: ReplQueueItem[] = []
  const notices: string[] = []
  const dispatched: string[] = []
  const records: unknown[] = []
  const names = opts.registered ?? [...NAMES, "loop"]
  const commands = names.map((name) => ({ name, control: false }))
  const wiring = createCompactWiring({
    agent: {
      agentCore: () =>
        ({
          recordControlAction: (entry: unknown) => {
            records.push(entry)
          },
        }) as never,
      noteSessionResumed: () => {},
    },
    loader: {
      hasCommand: (name: string) => commands.some((c) => c.name === name),
      listCommandInfo: () => commands,
    },
    abortBus: new AbortBus(),
    statusBus: new StatusBus(),
    editor: {},
    queue,
    turnRunning: () => false,
    turnOpening: () => opts.turnOpening === true,
    persistQueue: () => {},
    renderDecoration: () => {},
    wakeWaiter: () => {},
    writeNoticeLines: (lines) => {
      notices.push(...lines)
    },
    compactStream: () => ({}),
    flushLine: () => {},
    enqueuePrompt: () => {},
    dispatch: async (text) => {
      dispatched.push(text)
    },
    env: { MINIMAL_AGENT_REWIND_UX: opts.ux === false ? "0" : "1" },
  })
  return { wiring, queue, notices, dispatched, records }
}

const schedule: NonNullable<InjectMeta["schedule"]> = {
  id: "daily",
  instanceKey: "k1",
  delivery: "all",
  triggeredAt: 1_000,
}

for (const ux of [true, false]) {
  describe(`a rewind line from an inject or a schedule, switch ${ux ? "on" : "off"} (RW-165)`, () => {
    for (const name of NAMES) {
      const line = name === "history-edit" ? "/history-edit commit 17" : `/${name}`

      it(`submitSlash refuses /${name} from an inject: no run, no queue row, one notice`, async () => {
        const t = setup({ ux })
        const inject: InjectMeta = { injectSource: "subagent:A4" }
        expect(t.wiring.submitSlash(line, [], undefined, "subagent:A4", inject)).toBe(true)
        await Bun.sleep(5)
        expect(t.dispatched).toEqual([])
        expect(t.queue).toEqual([])
        expect(t.notices).toEqual([
          `refused /${name} from an injected prompt: only the user can rewind the chat`,
        ])
      })

      it(`submitSlash refuses /${name} from a source that is not the user`, async () => {
        const t = setup({ ux })
        expect(t.wiring.submitSlash(line, [], undefined, "cron:abc")).toBe(true)
        await Bun.sleep(5)
        expect(t.dispatched).toEqual([])
        expect(t.queue).toEqual([])
        expect(t.notices).toHaveLength(1)
      })

      it(`submitSlash refuses a scheduled /${name}: it never goes into the queue`, async () => {
        const t = setup({ ux })
        const inject: InjectMeta = { injectSource: "cron:daily", schedule }
        expect(t.wiring.submitSlash(line, [], undefined, "cron:daily", inject)).toBe(true)
        await Bun.sleep(5)
        expect(t.dispatched).toEqual([])
        expect(t.queue).toEqual([])
        expect(t.notices).toHaveLength(1)
      })

      it(`runQueued refuses a /${name} row with a schedule from the queue file`, async () => {
        const t = setup({ ux })
        await t.wiring.runQueued({
          text: line,
          commitLines: [],
          kind: "command",
          injectSource: "cron:daily",
          schedule,
        })
        expect(t.dispatched).toEqual([])
        expect(t.notices).toEqual([
          `refused /${name} from an injected prompt: only the user can rewind the chat`,
        ])
      })

      it(`runQueued refuses a /${name} row with an inject mark and no schedule`, async () => {
        const t = setup({ ux })
        await t.wiring.runQueued({ text: line, commitLines: [], kind: "command", source: "inject" })
        await t.wiring.runQueued({
          text: line,
          commitLines: [],
          kind: "command",
          injectSource: "intercom",
        })
        expect(t.dispatched).toEqual([])
        expect(t.notices).toHaveLength(2)
      })
    }

    it("refuses an injected line with more text: it must not go out as a typed prompt", async () => {
      // For the user, `/undo more text` is a typed prompt (RW-163). The dispatch
      // queues it with the source `user`, so an inject must stop before it.
      const t = setup({ ux })
      const inject: InjectMeta = { injectSource: "cron:daily", schedule }
      expect(t.wiring.submitSlash("/undo more text", [], undefined, "cron:daily", inject)).toBe(
        true,
      )
      expect(t.wiring.submitSlash("/rewind now", [], undefined, "subagent:A4")).toBe(true)
      await t.wiring.runQueued({
        text: "/undo more text",
        commitLines: [],
        kind: "command",
        injectSource: "cron:daily",
        schedule,
      })
      await Bun.sleep(5)
      expect(t.dispatched).toEqual([])
      expect(t.queue).toEqual([])
      expect(t.notices).toHaveLength(3)
    })

    it("writes no control record: the line is not a control command", () => {
      const t = setup({ ux })
      t.wiring.submitSlash("/undo", [], undefined, "cron:abc")
      expect(t.records).toEqual([])
    })

    it("an injected line that is not a rewind line still runs", async () => {
      const t = setup({ ux })
      expect(t.wiring.submitSlash("/loop 5m check", [], undefined, "cron:abc")).toBe(true)
      await t.wiring.runQueued({
        text: "/loop 5m check",
        commitLines: [],
        kind: "command",
        injectSource: "cron:daily",
        schedule,
      })
      await Bun.sleep(5)
      expect(t.dispatched).toEqual(["/loop 5m check", "/loop 5m check"])
      expect(t.notices).toEqual([])
    })

    it("an injected /undo with no such command is a plain prompt, as today", () => {
      const t = setup({ ux, registered: ["loop"] })
      expect(t.wiring.submitSlash("/undo", [], undefined, "cron:abc")).toBe(false)
      expect(t.notices).toEqual([])
    })
  })
}

describe("switch on: a rewind line of the user never goes into the queue", () => {
  for (const name of NAMES) {
    const line = name === "history-edit" ? "/history-edit commit 17 stop-turn" : `/${name}`

    it(`/${name} runs at once at idle`, async () => {
      const t = setup()
      expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
      await Bun.sleep(5)
      expect(t.dispatched).toEqual([line])
      expect(t.queue).toEqual([])
    })

    it(`/${name} runs at once while a compaction runs`, async () => {
      const t = setup()
      let release = (): void => {}
      const job = t.wiring.gate.run(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      )
      expect(t.wiring.gate.active()).toBe(true)
      expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
      await Bun.sleep(5)
      expect(t.dispatched).toEqual([line])
      expect(t.queue).toEqual([])
      release()
      await job
    })

    it(`/${name} runs at once while a turn opens`, async () => {
      const t = setup({ turnOpening: true })
      expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
      await Bun.sleep(5)
      expect(t.dispatched).toEqual([line])
      expect(t.queue).toEqual([])
    })

    it(`/${name} from the command.run path (no source, no inject) runs`, async () => {
      const t = setup({ turnOpening: true })
      expect(t.wiring.submitSlash(line, [])).toBe(true)
      await Bun.sleep(5)
      expect(t.dispatched).toEqual([line])
      expect(t.notices).toEqual([])
    })
  }

  it("another slash line of the user still waits in the queue in these 2 windows", async () => {
    const t = setup({ turnOpening: true })
    expect(t.wiring.submitSlash("/loop 5m check", [], undefined, "user")).toBe(true)
    await Bun.sleep(5)
    expect(t.dispatched).toEqual([])
    expect(t.queue.map((q) => [q.text, q.kind])).toEqual([["/loop 5m check", "command"]])
  })

  it("runQueued runs a rewind row with no inject mark (an old queue file)", async () => {
    const t = setup()
    await t.wiring.runQueued({ text: "/undo", commitLines: [], kind: "command" })
    expect(t.dispatched).toEqual(["/undo"])
    expect(t.notices).toEqual([])
  })
})

describe("switch off: a history-edit line of the user waits in the queue, as before", () => {
  const line = "/history-edit commit 17"

  it("runs at once at idle", async () => {
    const t = setup({ ux: false })
    expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
    await Bun.sleep(5)
    expect(t.dispatched).toEqual([line])
    expect(t.queue).toEqual([])
  })

  it("waits while a compaction runs, and the turn loop runs it later", async () => {
    const t = setup({ ux: false })
    let release = (): void => {}
    const job = t.wiring.gate.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
    await Bun.sleep(5)
    expect(t.dispatched).toEqual([])
    expect(t.queue.map((q) => [q.text, q.kind])).toEqual([[line, "command"]])
    release()
    await job
    await t.wiring.runQueued(t.queue.shift()!)
    expect(t.dispatched).toEqual([line])
    expect(t.notices).toEqual([])
  })

  it("waits while a turn opens, also from the command.run path", async () => {
    const t = setup({ ux: false, turnOpening: true })
    expect(t.wiring.submitSlash(line, [], undefined, "user")).toBe(true)
    expect(t.wiring.submitSlash("/history-edit commit 18", [])).toBe(true)
    await Bun.sleep(5)
    expect(t.dispatched).toEqual([])
    expect(t.queue.map((q) => [q.text, q.kind])).toEqual([
      [line, "command"],
      ["/history-edit commit 18", "command"],
    ])
    expect(t.notices).toEqual([])
  })
})
