/**
 * The rewind in the running loop (U-CLI-06): the hold, the order of the queue,
 * the turn stop, the origin of each prompt, and the switch-off proof.
 *
 * @module repl-live-area.rewind.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { loadQueue } from "@minimal-agent/core/host/queue-store"
import { type StartOptions, settle, startRepl, until } from "./repl-live-area.rewind.fixtures.ts"

type Repl = Awaited<ReturnType<typeof startRepl>>
const open: Repl[] = []
afterEach(async () => {
  for (const t of open.splice(0)) await t.stop()
})
async function start(o?: StartOptions): Promise<Repl> {
  const t = await startRepl(o)
  open.push(t)
  return t
}
const texts = (t: Repl) => t.runs.map((run) => run.text)

/** A turn of `first` runs, and `typed A` waits behind it. */
async function busy(o?: StartOptions): Promise<Repl> {
  const t = await start(o)
  t.submit("first")
  await until(() => t.runs.length === 1)
  t.submit("typed A")
  await settle()
  return t
}

const ESC = "\x1b[27u"
const STOP = "/history-edit commit 1 stop stop-turn"
const HELD = "1 typed prompt held until your next prompt"

describe("the hold after Rewind and stop", () => {
  it("holds a typed row, delivers a report, and the next prompt of the user goes first", async () => {
    const t = await busy()
    t.command(STOP)
    await until(() => t.log.includes("act"))
    await settle()
    expect(texts(t)).toEqual(["first"])
    expect(t.band()).toContain(HELD)
    expect(t.buffer()).toBe("")
    expect(t.log).not.toContain("noteAborted")
    await until(() => loadQueue(t.sid, t.root)[0]?.held === true)

    t.report("report")
    await until(() => t.runs.length === 2)
    expect(texts(t)[1]).toBe("report")
    expect(t.band()).toContain(HELD)
    t.runs[1]?.finish()
    await settle()
    expect(texts(t)).toEqual(["first", "report"])
    expect(t.band()).toContain(HELD)

    t.submit("mine")
    await until(() => t.runs.length === 3)
    expect(t.band()).not.toContain("held")
    t.runs[2]?.finish()
    await until(() => t.runs.length === 4)
    expect(texts(t)).toEqual(["first", "report", "mine", "typed A"])
  })

  it("a prompt sent while the turn of a report runs goes before the held rows", async () => {
    const t = await busy()
    t.command(STOP)
    await until(() => t.log.includes("act"))
    t.report("report")
    await until(() => t.runs.length === 2)
    expect(t.runs[1]?.queue?.take()).toBeNull()
    t.submit("mine")
    await settle()
    t.runs[1]?.finish()
    await until(() => t.runs.length === 3)
    expect(texts(t)[2]).toBe("mine")
  })

  it("an undo holds the typed rows too", async () => {
    const t = await busy()
    t.command("/history-edit undo 1 stop-turn")
    await until(() => t.log.includes("act"))
    await settle()
    expect(texts(t)).toEqual(["first"])
    expect(t.band()).toContain(HELD)
  })
})

describe("the hold after a restart", () => {
  it("keeps the held row of the queue file and shows its band", async () => {
    const t = await start({ saved: [{ text: "old", commitLines: [], source: "user", held: true }] })
    expect(t.runs).toEqual([])
    expect(t.band()).toContain(HELD)
    t.submit("mine")
    await until(() => t.runs.length === 1)
    expect(texts(t)).toEqual(["mine"])
  })

  it("with the switch off, the row runs at once", async () => {
    const t = await start({
      on: false,
      saved: [{ text: "old", commitLines: [], source: "user", held: true }],
    })
    await until(() => t.runs.length === 1)
    expect(texts(t)).toEqual(["old"])
  })
})

describe("the marker", () => {
  it("prints the marker of the panel one time", async () => {
    const t = await start()
    const marker = {
      title: "↶ Rewound to before prompt 3",
      rows: [{ label: "Removed", text: "1" }],
    }
    const panel = {
      title: { text: "Rewind", tone: "normal" },
      strip: [],
      keyRow: { pairs: [{ key: "Esc", verb: "close" }] },
      marker,
    }
    t.emit("editor.overlay.open", { owner: "history-edit", mode: "panel", keys: "panel" })
    t.emit("editor.picker.set", { owner: "history-edit", panel })
    t.command("/history-edit commit 1 stop")
    await until(() => t.log.includes("act"))
    await settle()
    expect(t.screen().split("Rewound to before prompt 3")).toHaveLength(2)
    expect(t.screen()).not.toContain("Conversation rewound")
  })
})

describe("the Esc hint", () => {
  const HINT = "Esc again to rewind"
  const give = (t: Repl) =>
    t.emit("editor.footer.set", { source: "history-edit", lines: [], escHint: HINT })

  it("shows in the status bar for 500 ms", async () => {
    const t = await start({ doubleEscapeMs: 500 })
    give(t)
    t.stdin.send(ESC)
    await until(() => t.footer().includes(HINT))
    await settle(600)
    expect(t.footer()).not.toContain(HINT)
  })

  it("goes away when the panel opens", async () => {
    const t = await start({ doubleEscapeMs: 500 })
    give(t)
    t.stdin.send(ESC)
    await until(() => t.footer().includes(HINT))
    t.emit("editor.overlay.open", { owner: "history-edit", mode: "panel", keys: "panel" })
    expect(t.footer()).not.toContain(HINT)
  })
})

describe("rewind and send", () => {
  it("runs the new prompt before the queue that stays", async () => {
    const t = await busy()
    t.command("/history-edit commit 1 stop-turn")
    await until(() => t.runs.length === 2)
    expect(texts(t)[1]).toBe("replacement")
    expect(t.runs[1]?.origin).toEqual({ source: "user" })
    t.runs[1]?.finish()
    await until(() => t.runs.length === 3)
    expect(texts(t)).toEqual(["first", "replacement", "typed A"])
  })
})

describe("the stop of a running turn", () => {
  it("keeps the queue, and the stopped prompt comes back when the act fails", async () => {
    const t = await busy({ failWrite: true })
    t.command(STOP)
    await until(() => t.log.includes("refused:write"))
    await settle()
    expect(t.buffer()).toBe("first")
    expect(t.log.filter((entry) => entry === "noteAborted")).toHaveLength(1)
    expect(texts(t)).toEqual(["first"])
    expect(t.band()).toContain(HELD)
  })

  it("refuses the act with no stop-turn word, and the turn goes on", async () => {
    const t = await busy()
    t.command("/history-edit commit 1 stop")
    await until(() => t.log.includes("refused:busy"))
    t.runs[0]?.finish()
    await until(() => t.runs.length === 2)
    expect(texts(t)).toEqual(["first", "typed A"])
  })

  it("puts the stopped prompt before the draft that an open panel saved", async () => {
    const t = await busy({ failWrite: true })
    t.editor.setBuffer("draft")
    t.editor.openOverlay("history-edit", { mode: "panel", keys: "panel" })
    t.command(STOP)
    await until(() => t.log.includes("refused:write"))
    await settle()
    t.editor.closeOverlay("history-edit")
    expect(t.buffer()).toBe("first\ndraft")
  })

  it("keeps the stopped prompt when a modal of another owner covers the panel", async () => {
    const t = await busy({ failWrite: true })
    t.editor.setBuffer("draft")
    t.emit("editor.overlay.open", { owner: "history-edit", mode: "panel", keys: "panel" })
    t.emit("editor.overlay.open", { owner: "other" })
    await settle()
    t.command(STOP)
    await until(() => t.log.includes("refused:write"))
    await settle()
    expect(t.buffer()).toBe("")
    t.emit("editor.overlay.close", { owner: "other" })
    await settle()
    expect(t.buffer()).toBe("first\ndraft")
  })

  it("a user stop under an open panel puts the texts in the saved draft", async () => {
    const t = await busy()
    t.editor.setBuffer("draft")
    t.editor.openOverlay("history-edit", { mode: "panel", keys: "editor" })
    t.editor.setBuffer("staged")
    t.runs[0]?.fail(Object.assign(new Error("aborted"), { name: "AbortError" }))
    await settle()
    expect(t.buffer()).toBe("staged")
    t.editor.closeOverlay("history-edit")
    expect(t.buffer()).toBe("1. first\n2. typed A\ndraft")
  })
})

describe("the origin of a prompt", () => {
  it("names the user and the inject, and a drain takes one origin group", async () => {
    const t = await start()
    t.submit("typed")
    await until(() => t.runs.length === 1)
    expect(t.runs[0]?.origin).toEqual({ source: "user" })
    t.submit("more")
    t.report("report")
    await settle()
    const queue = t.runs[0]?.queue
    expect(queue?.take()).toBe("more")
    expect(queue?.lastOrigin?.()).toEqual({ source: "user" })
    expect(queue?.take()).toBe("report")
    expect(queue?.lastOrigin?.()).toEqual({ source: "inject", injectSource: "subagent:A1" })
    expect(queue?.take()).toBeNull()
    t.runs[0]?.finish()
    await settle()
    t.report("alone", "cron:7")
    await until(() => t.runs.length === 2)
    expect(t.runs[1]?.origin).toEqual({ source: "inject", injectSource: "cron:7" })
  })
})

describe("the editor facts", () => {
  it("gives the running turn and the queue count to the key hook", async () => {
    const t = await busy()
    const seen: Record<string, unknown>[] = []
    t.loader.hooks().on("editor.key", (payload) => void seen.push({ ...(payload as object) }), {
      caller: "agent",
      priority: 1,
      label: "test:facts",
    } as never)
    t.stdin.send("\x1b[B")
    await until(() => seen.length > 0)
    expect(seen[0]).toMatchObject({ turnRunning: true, compacting: false, queued: 1, panel: 1 })
  })
})

describe("live recovery", () => {
  const overflow = () => new Error("context_length_exceeded: too long")
  async function retry(t: Repl): Promise<void> {
    await until(() => t.runs.length === 1)
    t.runs[0]?.fail(overflow())
    await until(() => t.runs.length === 2)
    expect(t.runs[1]?.text).toBe("expanded")
  }

  it("restores a failed retry and waiting prompts before the saved panel draft", async () => {
    const t = await start({ recovery: {} })
    t.submit("typed")
    await retry(t)
    t.submit("waiting")
    await settle()
    t.editor.setBuffer("draft")
    t.editor.openOverlay("history-edit", { mode: "panel", keys: "editor" })
    t.editor.setBuffer("staged")
    t.runs[1]?.fail(overflow())
    await until(() => t.screen().includes("The prompt is back in the editor"))
    const staged = t.buffer()
    t.editor.closeOverlay("history-edit")
    expect(t.buffer()).toBe("1. typed\n2. waiting\ndraft")
    expect(staged).toBe("staged")
  })

  it.each([true, false])("Esc returns the typed retry (switch on: %p)", async (on) => {
    const t = await start({ on, recovery: {} })
    t.submit("typed")
    await retry(t)
    t.editor.setBuffer("draft")
    t.stdin.send(ESC)
    await until(() => t.log.includes("noteAborted"))
    expect(t.buffer()).toBe("typed\ndraft")
  })

  it("a failed rewind returns the typed retry", async () => {
    const t = await start({ recovery: {}, failWrite: true })
    t.submit("typed")
    await retry(t)
    t.command(STOP)
    await until(() => t.log.includes("refused:write"))
    await settle()
    expect(t.buffer()).toBe("typed")
  })

  it.each([true, false])("Esc excludes a report retry (scheduled: %p)", async (scheduled) => {
    const t = await start({ recovery: {} })
    const schedule = { id: "a", instanceKey: "job:a", delivery: "latest", triggeredAt: 1 } as const
    t.bus.emit("prompt.inject", {
      text: "report",
      ...(scheduled ? { sessionId: t.sid, schedule, source: "cron:a" } : {}),
    })
    await retry(t)
    t.editor.setBuffer("draft")
    t.stdin.send(ESC)
    await until(() => t.log.includes("noteAborted"))
    expect(t.buffer()).toBe("draft")
  })

  it.each([true, false])("saves retry metadata after progress (keyed: %p)", async (keyed) => {
    const meta = keyed ? { injectSource: "intercom", coalesceKey: "mail" } : { retryDraft: "typed" }
    let stale = false
    const t = await start({
      saved: [{ text: "expanded", commitLines: [], source: "recovery", ...meta }],
      recovery: {
        progress: true,
        onCompact: () => {
          stale = true
        },
      },
      isStale: () => stale,
    })
    await until(() => t.runs.length === 1)
    t.runs[0]?.fail(overflow())
    await until(() => t.band().includes("not sent"))
    await until(() => loadQueue(t.sid, t.root)[0]?.ownTurn === true)
    expect(loadQueue(t.sid, t.root)[0]).toMatchObject({ source: "recovery", ...meta })
  })
})

describe("a recovery row of the queue file", () => {
  it.each([true, false])("goes back to the editor after a stop (switch on: %p)", async (on) => {
    const t = await start({ on, saved: [{ text: "big", commitLines: [], source: "recovery" }] })
    await until(() => t.runs.length === 1)
    t.runs[0]?.fail(Object.assign(new Error("aborted"), { name: "AbortError" }))
    await settle()
    expect(t.buffer()).toBe("big")
    expect(t.runs[0]?.origin).toEqual({ source: "recovery" })
  })
})

describe("the switch off", () => {
  it("a saved expansion goes back to the editor after a stop", async () => {
    const saved: StartOptions["saved"] = [
      { text: "first", commitLines: [], source: "user" },
      { text: "template", commitLines: [], source: "expand" },
    ]
    const t = await start({ on: false, saved })
    await until(() => t.runs.length === 1)
    t.runs[0]?.fail(Object.assign(new Error("aborted"), { name: "AbortError" }))
    await settle()
    expect(t.buffer()).toBe("1. first\n2. template")
    expect(texts(t)).toEqual(["first"])
  })

  it("a typed `stop-turn` line stops no turn and holds no row", async () => {
    const t = await busy({ on: false })
    t.command("/history-edit commit 1 stop-turn")
    await until(() => t.log.includes("act"))
    await settle()
    expect(t.screen()).not.toContain("ABORTED")
    expect(texts(t)).toEqual(["first"])
    t.runs[0]?.finish()
    await until(() => t.runs.length === 2)
    t.runs[1]?.finish()
    await until(() => t.runs.length === 3)
    // The accepted text goes to the end of the queue, as before.
    expect(texts(t)).toEqual(["first", "typed A", "replacement"])
    expect(t.band()).not.toContain("held")
  })

  it("installs no host, makes no stale check and holds no row", async () => {
    const t = await busy({ on: false, isStale: () => true })
    expect(t.handlers).toEqual([])
    t.report("report")
    await settle()
    // The drain takes the full queue in one text, as before.
    expect(t.runs[0]?.queue?.take()).toBe("typed A\n\nreport")
    expect(t.runs[0]?.queue?.lastOrigin?.()).toBeUndefined()
    t.runs[0]?.finish()
    await settle()
    expect(t.band()).toBe("")
    t.submit("next")
    await until(() => t.runs.length === 2)
    expect(t.staleCalls()).toBe(0)
    expect(t.screen()).not.toContain("Another process")
  })
})
