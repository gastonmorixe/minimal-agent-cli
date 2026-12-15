/**
 * N2 / SPEC-FLEET-9: a control slash command (one that switches the target,
 * the credential, the model or the effort) runs only for the user. From an
 * injected prompt it is refused, with one notice and one refused
 * `control_action` record; a plain slash command from an inject still runs.
 *
 * @module repl-compact-wiring.control.test
 */

import { describe, expect, it } from "bun:test"
import { StatusBus } from "@minimal-agent/core/host/status-bus"
import { AbortBus } from "./bus/abort-bus.ts"
import { createCompactWiring, type ReplQueueItem } from "./repl-compact-wiring.ts"

interface Recorded {
  action: string
  sender: string
  target: string
  decision: string
  reason?: string
}

function setup() {
  const queue: ReplQueueItem[] = []
  const notices: string[] = []
  const records: Recorded[] = []
  const dispatched: string[] = []
  const commands = [
    { name: "provider", control: true },
    { name: "loop", control: false },
  ]
  const wiring = createCompactWiring({
    agent: {
      agentCore: () =>
        ({
          recordControlAction: (entry: Recorded) => {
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
  })
  return { wiring, notices, records, dispatched }
}

describe("control slash commands and the inject source (N2)", () => {
  it("refuses a control command from an inject: no dispatch, one notice, one refused record", () => {
    const { wiring, notices, records, dispatched } = setup()
    const handled = wiring.submitSlash("/provider other", [], undefined, "cron:abc")
    expect(handled).toBe(true)
    expect(dispatched).toEqual([])
    expect(records).toEqual([
      {
        action: "slash_command",
        sender: "inject:cron:abc",
        target: "/provider",
        decision: "refused",
        reason: "inject_source",
      },
    ])
    expect(notices).toEqual([
      "refused /provider from an injected prompt: only the user can change the target",
    ])
  })

  it("runs a control command from the user", async () => {
    const { wiring, records, dispatched } = setup()
    expect(wiring.submitSlash("/provider other", [], undefined, "user")).toBe(true)
    await Bun.sleep(5)
    expect(dispatched).toEqual(["/provider other"])
    expect(records).toEqual([])
  })

  it("runs a non-control command from an inject", async () => {
    const { wiring, records, dispatched } = setup()
    expect(wiring.submitSlash("/loop 5m /compact", [], undefined, "cron:abc")).toBe(true)
    await Bun.sleep(5)
    expect(dispatched).toEqual(["/loop 5m /compact"])
    expect(records).toEqual([])
  })
})
