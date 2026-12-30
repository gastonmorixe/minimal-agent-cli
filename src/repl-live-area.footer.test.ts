/** The live REPL must publish the session identity before any slot returns. */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import type { FooterSlot } from "./plugins-ui/resolve-slot.ts"
import { runReplLiveArea } from "./repl-live-area.ts"
import { makeSlot } from "./ui/status/live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler } from "./ui/status/live-area-scheduler.ts"

const env = {
  MINIMAL_AGENT_CONFIG: "",
  MINIMAL_AGENT_AGENT_NAME: "  Rowan  ",
  MINIMAL_AGENT_QUOTA_OVERFLOW: "truncate",
  COLUMNS: "100",
}
const saved = new Map<string, string | undefined>()
beforeEach(() => {
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key])
    process.env[key] = value
  }
  process.env.MINIMAL_AGENT_CONFIG = `${import.meta.dir}/${randomUUID()}.json`
})
afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function checkFooter(slots: FooterSlot[], check: (text: string) => void) {
  const sessionId = randomUUID()
  const editor = new EventEmitter()
  let text = ""
  const ready = Promise.withResolvers<void>()
  const timeout = setTimeout(() => ready.reject(new Error("No footer paint")), 1500)
  const done = runReplLiveArea(
    {
      pluginLoader: () => null,
      run() {
        throw new Error("Unexpected turn")
      },
    },
    {
      sessionId,
      statusRenderer: null,
      liveAreaSlots: slots,
      compositor: {
        mount() {},
        unmount() {},
        writeStream() {},
        withSuspendedLiveArea: async (fn) => fn(),
      },
      editor: Object.assign(editor, {
        start() {},
        stop() {},
        setFooterLines(lines: string[]) {
          text = Bun.stripANSI(lines.join("\n"))
          if (text) ready.resolve()
        },
      }),
    },
  )
  try {
    await Promise.race([ready.promise, done])
    expect(text).toContain(sessionId.slice(0, 8))
    expect(text).not.toContain(sessionId)
    expect(text).toContain("Rowan")
    check(text)
  } finally {
    clearTimeout(timeout)
    editor.emit("cancel")
    await done
  }
}

describe("live REPL footer", () => {
  it("starts without slots and forwards resize without a loader bus", async () => {
    const resize = spyOn(LiveAreaScheduler.prototype, "notifyResize")
    try {
      await checkFooter([], () => {
        process.stdout.emit("resize")
        expect(resize).toHaveBeenCalledTimes(1)
      })
    } finally {
      resize.mockRestore()
    }
  })

  it("keeps identity when an unrelated slot returns null", async () => {
    await checkFooter([makeSlot({ id: "other", invoke: async () => null })], () => {})
  })

  it("shows identity while structured quota data is pending", async () => {
    const pending = Promise.withResolvers<unknown>()
    let called = false
    const slot = makeSlot({ id: "quota", pluginId: "quota-status", invoke: async () => null })
    try {
      await checkFooter(
        [
          {
            ...slot,
            invokeFooterParts: () => {
              called = true
              return pending.promise
            },
          },
        ],
        () => expect(called).toBe(true),
      )
    } finally {
      pending.resolve([])
    }
  })
})
