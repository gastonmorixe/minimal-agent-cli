import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { EventBus } from "@minimal-agent/core/host/event-bus"
import { displayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"

import { setDecorationSuffix } from "../../terminal-kit/decoration-suffix.ts"
import { clearFooterTails, setFooterTail } from "../../terminal-kit/footer-tail.ts"
import { FakeClock, makeSink, makeSlot, type SlotSpec } from "./live-area-scheduler.fixtures.ts"
import { LiveAreaScheduler } from "./live-area-scheduler.ts"

let previousCols: string | undefined
let tty: PropertyDescriptor | undefined
let columns: PropertyDescriptor | undefined
beforeEach(() => {
  tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY")
  columns = Object.getOwnPropertyDescriptor(process.stdout, "columns")
  Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true })
  previousCols = process.env.COLUMNS
  process.env.COLUMNS = "80"
  setDecorationSuffix("")
  clearFooterTails()
})
afterEach(() => {
  if (tty) Object.defineProperty(process.stdout, "isTTY", tty)
  else Reflect.deleteProperty(process.stdout, "isTTY")
  if (columns) Object.defineProperty(process.stdout, "columns", columns)
  else Reflect.deleteProperty(process.stdout, "columns")
  if (previousCols === undefined) delete process.env.COLUMNS
  else process.env.COLUMNS = previousCols
  setDecorationSuffix("")
  clearFooterTails()
})

const layout = { identity: { sid: "deadbeef", name: "Mason" } }
const identity = "deadbeef (Mason)"

function setup(
  slots: ReturnType<typeof makeSlot>[],
  footerLayout?: typeof layout,
  readViewport?: () => { columns: number },
) {
  const clock = new FakeClock()
  const sink = makeSink()
  if (footerLayout) {
    sink.setFooterLines = (rows) => sink.footerCalls.push(rows.map((row) => Bun.stripANSI(row)))
  }
  const bus = new EventBus(() => {})
  const scheduler = new LiveAreaScheduler(slots, sink, {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    bus,
    footerLayout,
    readViewport,
  })
  scheduler.start()
  return { clock, sink, bus, scheduler }
}

it("refits to the injected output on resize instead of ambient COLUMNS", () => {
  let columns = displayWidth(identity) + 1
  setDecorationSuffix(" LSP")
  const { sink, scheduler } = setup([], layout, () => ({ columns }))
  expect(sink.footerCalls.at(-1)).toEqual([identity])
  columns += 4
  scheduler.notifyResize()
  expect(sink.footerCalls.at(-1)).toEqual([`${identity} LSP`])
  scheduler.stop()
})

it("fits legacy tails to injected columns instead of ambient COLUMNS", async () => {
  setFooterTail("tps", "28/tps")
  const slot = makeSlot({ id: "row", position: "footer", invoke: async () => "long carrier" })
  const { clock, sink, scheduler } = setup([slot], undefined, () => ({ columns: 8 }))
  await clock.tick(0)
  expect(sink.footerCalls.at(-1)).toEqual(["28/tps"])
  scheduler.stop()
})

function contribution(id: string, invokeFooterParts: () => Promise<unknown>) {
  const slot = makeSlot({ id, refreshMs: 1000, invoke: async () => "legacy" })
  slot.definition.placeholder = "waiting"
  slot.definition.refreshOn = ["terminal.resize"]
  return { ...slot, invokeFooterParts }
}

describe("LiveAreaScheduler footer composition", () => {
  it("keeps identity when TPS starts and restores cached parts on a live resize", async () => {
    const tail = "28/tps"
    const base = `5h 21%    ${identity}`
    process.env.COLUMNS = String(displayWidth(identity) + 1)
    let calls = 0
    let value = ""
    const row = contribution("row", async () => {
      calls++
      return [{ role: "quota", variants: ["5h 21%"] }]
    })
    const publisher = makeSlot({
      id: "publisher",
      invoke: async (ctx) => {
        ctx.setFooterTail?.(value)
        return null
      },
    })
    publisher.definition.refreshOn = ["llm.outputDelta"]
    const { clock, sink, bus, scheduler } = setup([row, publisher], layout)
    expect(sink.footerCalls).toEqual([[identity]])
    await clock.tick(0)
    value = tail
    bus.emit("llm.outputDelta", {})
    await clock.tick(0)
    expect(sink.footerCalls).toEqual([[identity]])
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    const columns = displayWidth(`${base}  ${tail}`) + 1
    Object.defineProperty(process.stdout, "columns", { value: columns, configurable: true })
    bus.emit("terminal.resize", {})
    await clock.tick(0)
    expect(sink.footerCalls.at(-1)).toEqual([`${base}  ${tail}`])
    expect(calls).toBe(1)
    scheduler.stop()
  })

  it("fits legacy tails to the live TTY instead of stale COLUMNS", async () => {
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true })
    Object.defineProperty(process.stdout, "columns", { value: 12, configurable: true })
    setFooterTail("tps", "28/tps")
    const row = makeSlot({ id: "row", position: "footer", invoke: async () => "long carrier" })
    const { clock, sink, scheduler } = setup([row])
    await clock.tick(0)
    const line = sink.footerCalls.at(-1)![0]!
    scheduler.stop()
    expect(line.endsWith("28/tps")).toBe(true)
    expect(displayWidth(line)).toBeLessThanOrEqual(11)
  })

  it("keeps a wide legacy row intact when no width is known", async () => {
    delete process.env.COLUMNS
    const carrier = "x".repeat(120)
    setFooterTail("tps", "28/tps")
    const row = makeSlot({ id: "row", position: "footer", invoke: async () => carrier })
    const { clock, sink, scheduler } = setup([row])
    await clock.tick(0)
    expect(sink.footerCalls.at(-1)).toEqual([`${carrier}  28/tps`])
    scheduler.stop()
  })

  it("paints identity without slots and only fits the suffix in spare cells", () => {
    process.env.COLUMNS = String(displayWidth(identity) + 1)
    setDecorationSuffix(" LSP")
    const { sink, scheduler } = setup([], layout)
    expect(sink.footerCalls).toEqual([[identity]])
    process.env.COLUMNS = "80"
    scheduler.notifyResize()
    expect(sink.footerCalls.at(-1)).toEqual([`${identity} LSP`])
    scheduler.stop()
    process.env.COLUMNS = "10"
    scheduler.notifyResize()
    expect(sink.footerCalls).toHaveLength(2)
  })

  it("commits held contributions together and keeps the suffix on the pinned row", async () => {
    let label = "old"
    const first = contribution("one", async () => [{ role: "quota", variants: [label] }])
    const second = contribution("two", async () => [{ role: "model", variants: ["model"] }])
    const roster = makeSlot({ id: "roster", order: 90, invoke: async () => "roster" })
    setDecorationSuffix(" LSP")
    const { clock, sink, bus, scheduler } = setup([roster, first, second], layout)
    await clock.tick(0)
    expect(sink.footerCalls.at(-1)).toEqual(["roster LSP", `old    model    ${identity}`])
    label = "new"
    await clock.tick(700)
    bus.emit("terminal.resize", {})
    expect(sink.footerCalls.at(-1)).toEqual(["roster LSP", `old    model    ${identity}`])
    await clock.tick(310)
    expect(sink.footerCalls.at(-1)).toEqual(["roster LSP", `new    model    ${identity}`])
    scheduler.stop()
  })

  it("never falls back to a legacy placeholder or handler on failure or timeout", async () => {
    const rejected = contribution("rejected", async () => {
      throw new Error("offline")
    })
    const slow = contribution("slow", () => new Promise(() => {}))
    slow.definition.timeoutMs = 10
    const { clock, sink, scheduler } = setup([rejected, slow], layout)
    await clock.tick(20)
    expect(sink.footerCalls).toEqual([[identity]])
    scheduler.stop()
    const legacy = setup([rejected])
    await legacy.clock.tick(0)
    expect(legacy.sink.footerCalls).toEqual([["waiting"], ["legacy"]])
    legacy.scheduler.stop()
  })

  it("isolates the protected row from open styles and cursor controls on legacy rows", async () => {
    const clock = new FakeClock()
    const sink = makeSink()
    const header = makeSlot({ id: "header", position: "header", invoke: async () => "top\x1b[2J" })
    const footer = makeSlot({ id: "other", invoke: async () => "\x1b[8mplugin\x1b[H" })
    header.definition.placeholder = "loading\x1b]0;unfinished"
    footer.definition.placeholder = "\x1b[8mwaiting"
    const scheduler = new LiveAreaScheduler([header, footer], sink, {
      footerLayout: layout,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      now: clock.now,
    })
    scheduler.start()
    await clock.tick(0)
    expect(sink.decorationCalls).toEqual([["loading"], ["top"]])
    expect(sink.footerCalls.map(([first]) => first)).toEqual([
      "\x1b[8mwaiting\x1b[0m",
      "\x1b[8mplugin\x1b[0m",
    ])
    for (const [, row] of sink.footerCalls) {
      expect(row?.startsWith("\x1b[0m")).toBe(true)
      expect(Bun.stripANSI(row!)).toBe(identity)
    }
    scheduler.stop()
    const legacy = setup([footer])
    await legacy.clock.tick(0)
    expect(legacy.sink.footerCalls.at(-1)).toEqual(["\x1b[8mplugin\x1b[H"])
    legacy.scheduler.stop()
  })

  it("uses the largest row charge when the same slot owns distinct destinations", async () => {
    const widths: number[] = []
    let value = "head\nbody"
    const widget = makeSlot({
      id: "widget",
      refreshMs: 1000,
      invoke: async (ctx) => {
        widths.push(ctx.footerReservedWidth ?? -1)
        return value
      },
    })
    widget.definition.placeholder = value
    setDecorationSuffix(" LSP")
    setFooterTail("speed", "28/tps")
    const { clock, sink, scheduler } = setup([widget])
    await clock.tick(0)
    expect(sink.footerCalls.at(-1)).toEqual(["head LSP", "body  28/tps"])
    value = "single"
    await clock.tick(1010)
    expect(sink.footerCalls.at(-1)).toEqual(["single LSP  28/tps"])
    await clock.tick(1000)
    expect(widths).toEqual([9, 9, 13])
    scheduler.stop()
  })

  it("does not guess between cold slots and follows the visible fallback after refresh", async () => {
    const seen: number[] = []
    const base = makeSlot({
      id: "base",
      refreshMs: 1000,
      invoke: async (ctx) => {
        seen.push(ctx.footerReservedWidth ?? -1)
        return "base"
      },
    })
    const pinned = makeSlot({
      id: "pinned",
      order: 10,
      refreshMs: 1000,
      invoke: async (ctx) => (ctx.tick === 0 ? "pinned" : null),
    })
    setDecorationSuffix(" LSP")
    setFooterTail("speed", "28/tps")
    const { clock, sink, scheduler } = setup([pinned, base])
    await clock.tick(0)
    expect(sink.footerCalls.at(-1)).toEqual(["base", "pinned LSP  28/tps"])
    await clock.tick(1010)
    expect(sink.footerCalls.at(-1)).toEqual(["base LSP  28/tps"])
    await clock.tick(1000)
    expect(seen).toEqual([1, 1, 13])
    scheduler.stop()
  })

  it("charges only the pinned suffix row and the last tail row on concurrent calls", async () => {
    const widths: Record<string, number[]> = {}
    function row(
      id: string,
      order: number,
      text: string,
      position: SlotSpec["position"] = "footer",
    ) {
      const slot = makeSlot({
        id,
        order,
        position,
        refreshMs: 1000,
        invoke: async (ctx) => {
          ;(widths[id] ??= []).push(ctx.footerReservedWidth ?? -1)
          return text
        },
      })
      slot.definition.placeholder = text
      return slot
    }
    setDecorationSuffix("\x1b[2m LSP\x1b[22m")
    setFooterTail("speed", "28/tps")
    const { clock, sink, scheduler } = setup([
      row("last", 100, "status"),
      row("panel", 0, "panel\nworker"),
      row("empty", 20, ""),
      row("first", 90, "roster"),
      row("header", 10, "top", "header"),
      row("emptyLast", 110, ""),
    ])
    await clock.tick(0)
    await clock.tick(1010)
    expect(sink.decorationCalls.at(-1)).toEqual(["top"])
    expect(sink.footerCalls.at(-1)).toEqual([
      "panel",
      "worker",
      "roster\x1b[2m LSP\x1b[22m",
      "status  28/tps",
    ])
    expect(widths).toEqual({
      panel: [1, 1],
      empty: [1, 1],
      header: [1, 1],
      first: [5, 5],
      last: [9, 9],
      emptyLast: [1, 1],
    })
    scheduler.stop()
  })
})
