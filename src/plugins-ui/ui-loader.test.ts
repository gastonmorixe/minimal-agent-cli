/**
 * The CLI plugin UI loader (S35): `ctx.tui` is absent for headless entries
 * and present for `ui` entries. A `ui.setup` module fills the plugin's
 * style slots from `ctx.tui.kit` (S41). Flat manifests get no ui part.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { LiveAreaHandlerContext } from "@minimal-agent/core/plugin-api/types/plugin"

import { createTerminalSignalHost } from "../ui/terminal/terminal-signals.ts"
import { loadPluginUi, terminalUiCapability } from "./ui-loader.ts"

it("keeps the setup reader and legacy columns live across resizes", () => {
  let size: { columns?: number; rows?: number } = {}
  const tui = terminalUiCapability(() => size)
  const read = tui.readViewport
  expect(read()).toEqual({})
  expect(tui.columns).toBe(80)
  size = { columns: 53, rows: 17 }
  expect(read()).toEqual(size)
  expect(tui.columns).toBe(53)
  size = { columns: 102, rows: 24 }
  expect(read()).toEqual(size)
  expect(tui.columns).toBe(102)
})

/** A handler body that reports whether its ctx has `tui`. */
const TOOL_BODY = `export default async (ctx) => ({
  kind: "tool_result",
  content: JSON.stringify({ hasTui: "tui" in ctx && ctx.tui !== undefined }),
})`
const SLOT_BODY = `export default async (ctx) =>
  JSON.stringify({ hasTui: ctx.tui !== undefined, capability: ctx.tui?.capability ?? null })`

const TOOL_ENTRY = {
  id: "probe",
  trigger: {
    type: "tool",
    tool: {
      name: "UiProbe",
      description: "probe",
      input_schema: { type: "object", properties: {} },
      explicitName: true,
    },
  },
  handler: { type: "module", path: "./tool.ts", export: "default" },
  interactive: false,
}
const SLOT_ENTRY = { id: "probe_slot", handler: { type: "module", path: "./slot.ts" } }

/** A minimal live-area ctx; the loader adds `tui`. */
function slotCtx(dir: string): LiveAreaHandlerContext {
  return {
    packageDir: dir,
    cwd: dir,
    env: {},
    abort: new AbortController().signal,
    stderr: process.stderr,
    log: {} as LiveAreaHandlerContext["log"],
    tick: 0,
  } as LiveAreaHandlerContext
}

describe("loadPluginUi (S35)", () => {
  let root: string
  let pluginsDir: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cli-ui-loader-"))
    pluginsDir = join(root, "plugins")
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function writePlugin(id: string, manifest: Record<string, unknown>): string {
    const dir = join(pluginsDir, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({ id, name: id, version: "0.1.0", description: "t", ...manifest }),
    )
    writeFileSync(join(dir, "tool.ts"), TOOL_BODY)
    writeFileSync(join(dir, "slot.ts"), SLOT_BODY)
    return dir
  }

  async function boot(disabled: string[] = []) {
    const logs: string[] = []
    const loader = await PluginLoader.load({
      roots: { embedded: [pluginsDir] },
      logger: (m) => logs.push(m),
      disabledPluginIds: new Set(disabled),
    })
    const ui = await loadPluginUi({
      packages: loader.loadedPackages(),
      logger: (m) => logs.push(m),
    })
    return { loader, ui, logs }
  }

  it("ctx.tui is absent for a headless entry and present for a ui entry", async () => {
    const dir = writePlugin("ui-probe", {
      headless: { tools: [TOOL_ENTRY] },
      ui: { liveAreaSlots: [SLOT_ENTRY] },
    })
    const { loader, ui, logs } = await boot()

    const toolResult = await loader.dispatch(
      { type: "tool", name: "UiProbe", input: {}, tool_use_id: "t1" },
      dir,
    )
    expect(toolResult.kind).toBe("tool_result")
    if (toolResult.kind !== "tool_result") throw new Error("unreachable")
    expect(JSON.parse(toolResult.content as string)).toEqual({ hasTui: false })

    expect(ui.liveAreaSlots.map((s) => s.definition.id)).toEqual(["probe_slot"])
    const slot = ui.liveAreaSlots[0]
    if (!slot) throw new Error("no slot")
    expect(slot.definition.position).toBe("footer")
    expect(slot.definition.refreshMs).toBe(60_000)
    const out = await slot.invoke(slotCtx(dir))
    expect(JSON.parse(out ?? "{}")).toEqual({ hasTui: true, capability: "ui.terminal" })
    expect(logs).toEqual([])
  })

  it("grants tui to footer parts without changing legacy invocation", async () => {
    const dir = writePlugin("parts", {
      headless: { tools: [TOOL_ENTRY] },
      ui: {
        liveAreaSlots: [
          SLOT_ENTRY,
          { ...SLOT_ENTRY, id: "top", position: "header" },
          { id: "child", handler: { type: "subprocess", command: ["slot.ts"] } },
          { id: "bad", handler: { type: "module", path: "./bad.ts" } },
          { id: "missing", handler: { type: "module", path: "./missing.ts" } },
        ],
      },
    })
    writeFileSync(
      join(dir, "slot.ts"),
      `let calls = 0
       export default async ctx => ctx.tui.capability + ++calls
       export async function footerPartsV1(ctx) {
         if (ctx.tick) throw new Error("parts failed")
         return [{ text: ctx.tui.capability }]
       }`,
    )
    writeFileSync(join(dir, "bad.ts"), `${SLOT_BODY}\nexport const footerPartsV1 = true`)
    writeFileSync(join(dir, "missing.ts"), "export async function footerPartsV1() { return [] }")
    const { ui, logs } = await boot()
    expect(ui.slotIds).toEqual(["probe_slot", "top", "child", "bad"])
    expect(logs.some((line) => line.includes("no default export function"))).toBe(true)
    const [footer, ...others] = ui.liveAreaSlots
    for (const other of others) expect(other).not.toHaveProperty("invokeFooterParts")
    if (!footer?.invokeFooterParts) throw new Error("missing footer parts")
    const ctx = slotCtx(dir)
    expect(await footer.invokeFooterParts(ctx)).toEqual([{ text: "ui.terminal" }])
    await expect(footer.invokeFooterParts({ ...ctx, tick: 1 })).rejects.toThrow("parts failed")
    expect(await footer.invoke(ctx)).toBe("ui.terminal1")
  })

  it("imports embedded footer parts only when the UI runs", async () => {
    const { clearEmbeddedPlugins, embeddedPluginPackages, registerEmbeddedPlugins } = await import(
      "@minimal-agent/core/host-kit/embedded-plugins"
    )
    let imports = 0
    const manifest = JSON.stringify({ ui: { liveAreaSlots: [SLOT_ENTRY] } })
    registerEmbeddedPlugins(
      {
        buildId: "parts",
        packages: {
          "ma-parts-plugin": {
            texts: { "manifest.json": manifest },
            files: {},
            modules: {
              "slot.ts": async () => {
                imports++
                return {
                  default: async () => "legacy",
                  footerPartsV1: async (ctx: LiveAreaHandlerContext) => [ctx.tui?.capability],
                }
              },
            },
          },
        },
      },
      { cacheRoot: join(root, "cache") },
    )
    try {
      const [pkg] = embeddedPluginPackages()
      if (!pkg) throw new Error("missing embedded package")
      const logs: string[] = []
      const options = {
        packages: [{ id: "parts", packageDir: pkg.dir }],
        logger: (msg: string) => logs.push(msg),
      }
      const discovery = await loadPluginUi({ ...options, importModules: false })
      expect(discovery).toEqual({ slotIds: [SLOT_ENTRY.id], liveAreaSlots: [] })
      expect(imports).toBe(0)
      const ui = await loadPluginUi(options)
      expect(logs).toEqual([])
      expect(imports).toBe(1)
      expect(await ui.liveAreaSlots[0]?.invokeFooterParts?.(slotCtx(pkg.dir))).toEqual([
        "ui.terminal",
      ])
    } finally {
      clearEmbeddedPlugins()
    }
  })

  it("loads no ui part for a flat manifest (S41)", async () => {
    writePlugin("flat-probe", { tuis: [TOOL_ENTRY], liveAreaSlots: [SLOT_ENTRY] })
    const { ui, logs } = await boot()
    expect(ui.liveAreaSlots).toEqual([])
    expect(logs.some((l) => l.includes("flat-probe"))).toBe(true)
  })

  it("ui.setup fills the style slots that the headless handler reads (S41)", async () => {
    const dir = writePlugin("style-probe", {
      headless: {
        tools: [{ ...TOOL_ENTRY, handler: { ...TOOL_ENTRY.handler, path: "./styled.ts" } }],
      },
      ui: { setup: { type: "module", path: "./ui/setup.ts" } },
    })
    mkdirSync(join(dir, "ui"), { recursive: true })
    writeFileSync(
      join(dir, "style.ts"),
      `import { createStyleSlots } from "@minimal-agent/core/plugin-api/utils/style-slots"
export const slots = createStyleSlots()`,
    )
    writeFileSync(
      join(dir, "styled.ts"),
      `import { slots } from "./style.ts"
export default async () => ({ kind: "tool_result", content: "plain", display: slots.styles.dim("body") })`,
    )
    writeFileSync(
      join(dir, "ui", "setup.ts"),
      `import { slots } from "../style.ts"
export default (ctx) => { slots.install(ctx.tui.kit) }`,
    )
    const logs: string[] = []
    const loader = await PluginLoader.load({
      roots: { embedded: [pluginsDir] },
      logger: (m) => logs.push(m),
    })
    const call = { type: "tool" as const, name: "UiProbe", input: {}, tool_use_id: "t1" }
    const before = await loader.dispatch(call, dir)
    if (before.kind !== "tool_result") throw new Error("unreachable")
    expect(before.display).toBe("body")
    await loadPluginUi({ packages: loader.loadedPackages(), logger: (m) => logs.push(m) })
    const after = await loader.dispatch(call, dir)
    if (after.kind !== "tool_result") throw new Error("unreachable")
    expect(after.content).toBe("plain")
    expect(after.display).toBe("\x1b[2mbody\x1b[22m")
    expect(logs).toEqual([])
  })

  it("logs a ui.setup without a default export and keeps the slots", async () => {
    const dir = writePlugin("nosetup-probe", {
      headless: {},
      ui: { setup: { type: "module", path: "./slot-none.ts" }, liveAreaSlots: [SLOT_ENTRY] },
    })
    writeFileSync(join(dir, "slot-none.ts"), "export const x = 1")
    const { ui, logs } = await boot()
    expect(ui.liveAreaSlots.map((s) => s.definition.id)).toEqual(["probe_slot"])
    expect(logs.some((l) => l.includes("ui.setup") && l.includes("no default export"))).toBe(true)
  })

  it("a setup that throws after a claim gives the code to the next plugin", async () => {
    const setup = { setup: { type: "module", path: "./setup.ts", export: "default" } }
    const bad = writePlugin("bad", { ui: setup })
    writeFileSync(
      join(bad, "setup.ts"),
      `export default ({ terminal }) => {
        terminal.claim(2).write("stale")
        terminal.onProbe(() => {})
        throw new Error("broken")
      }`,
    )
    const good = writePlugin("good", { ui: setup })
    writeFileSync(
      join(good, "setup.ts"),
      `export default ({ terminal }) => void terminal.claim(2).write("good")`,
    )
    const logs: string[] = []
    const terminal = createTerminalSignalHost()
    await loadPluginUi({
      packages: [
        { id: "bad", packageDir: bad, permissions: ["ui:osc:2"] },
        { id: "good", packageDir: good, permissions: ["ui:osc:2"] },
      ],
      logger: (m) => logs.push(m),
      terminal,
    })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("broken")
    const facts = { env: { TERM: "xterm" }, isTTY: true }
    expect(terminal.wantsProbe(facts)).toBe(false)
    let bytes = ""
    terminal.attach({ ...facts, write: (s) => (bytes += s) })
    terminal.detach()
    expect(bytes).toContain("good")
    expect(bytes).not.toContain("stale")
  })

  it("loads no ui part for a plugin that core did not accept", async () => {
    writePlugin("off-probe", { headless: {}, ui: { liveAreaSlots: [SLOT_ENTRY] } })
    const { ui } = await boot(["off-probe"])
    expect(ui.liveAreaSlots).toEqual([])
  })

  it("skips a malformed ui slot and keeps the others", async () => {
    writePlugin("bad-probe", {
      headless: {},
      ui: {
        liveAreaSlots: [
          { id: "Bad ID!", handler: { type: "module", path: "./slot.ts" } },
          SLOT_ENTRY,
        ],
      },
    })
    const { ui, logs } = await boot()
    expect(ui.liveAreaSlots.map((s) => s.definition.id)).toEqual(["probe_slot"])
    expect(logs.some((l) => l.includes("live-area slot skipped"))).toBe(true)
  })
})

describe("loadPluginUi with importModules: false (S35)", () => {
  it("reads the slot ids from the manifest and imports nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "cli-ui-no-import-"))
    try {
      // The module throws on import. A read with no import never runs it,
      // as the setup entry or as a slot.
      writeFileSync(join(root, "slot.ts"), 'throw new Error("imported")\n')
      const entry = { type: "module", path: "./slot.ts" }
      writeFileSync(
        join(root, "manifest.json"),
        JSON.stringify({
          id: "u",
          ui: { setup: entry, liveAreaSlots: [{ id: "quota", handler: entry }] },
        }),
      )
      const logs: string[] = []
      const packages = [{ id: "u", packageDir: root }]
      const out = await loadPluginUi({
        packages,
        logger: (m) => logs.push(m),
        importModules: false,
      })
      expect(out.liveAreaSlots).toEqual([])
      expect(out.slotIds).toEqual(["quota"])
      expect(logs).toEqual([])
      // Control: with imports, the throwing module is imported and logged.
      const loaded = await loadPluginUi({ packages, logger: (m) => logs.push(m) })
      expect(loaded.slotIds).toEqual([])
      expect(logs.join("\n")).toContain("imported")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
