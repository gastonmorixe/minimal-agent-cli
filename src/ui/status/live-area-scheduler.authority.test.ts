import { expect, it } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { FakeClock, makeSink, makeSlot } from "./live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler } from "./live-area-scheduler.ts"

const tick = { text: "due", sessionId: "other", schedule: { id: "job", instanceKey: "key" } }
const plain = { text: "plain" }

for (const [pluginId, id, sessionId, allowed] of [
  ["schedule", "cron_heartbeat", "host", true],
  ["other", "cron_heartbeat", "host", false],
  ["schedule", "other", "host", false],
  ["schedule", "cron_heartbeat", undefined, false],
] as const) {
  it(`checks schedule authority for ${pluginId}/${id} with session ${sessionId}`, async () => {
    const bus = new EventBus(() => {})
    const events: unknown[] = []
    for (const name of ["schedule.cancel", "prompt.inject", "other.event"]) {
      bus.on(name, ({ payload }) => {
        events.push([name, payload])
      })
    }
    const slot = makeSlot({
      pluginId,
      id,
      invoke: async (ctx) => {
        ctx.emit?.("schedule.cancel", tick)
        ctx.emit?.("prompt.inject", { ...tick })
        ctx.emit?.("prompt.inject", {
          get text() {
            return "getter"
          },
        })
        ctx.emit?.("prompt.inject", { text: "bad", source: {} })
        const input = { ...plain, extra: tick }
        ctx.emit?.("prompt.inject", input)
        input.text = "changed"
        ctx.emit?.("other.event", tick)
        return null
      },
    })
    const clock = new FakeClock()
    const scheduler = new LiveAreaScheduler([slot], makeSink(), {
      bus,
      ...(sessionId ? { agent: { sessionId, pid: 1, model: "test", version: "test" } } : {}),
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
    })
    scheduler.start()
    await clock.tick(0)
    scheduler.stop()
    expect(events).toEqual([
      ...(allowed ? [["prompt.inject", { ...tick, sessionId: "host" }]] : []),
      ["prompt.inject", plain],
      ["other.event", tick],
    ])
  })
}
