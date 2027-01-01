/**
 * The warnings of the diagnostics plugin on the terminal: the real plugin,
 * loaded by the real loader, a real diagnostic bus, the real scrollback sink
 * and the real footer surface. Only the language server is fake (a small
 * script that is the `tsc` of a temp project).
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { createDiagnosticBus, type LogEvent } from "@minimal-agent/core/host/diagnostics"
import { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import { SIBLING_REPO_ROOT, siblingPluginOrSkip } from "../../test-utils/sibling-repo.ts"
import { TuiDiagnosticSurface } from "./diagnostic-surface.ts"
import { ScrollbackDiagnosticSink } from "./scrollback.ts"

const PLUGIN = "ma-diagnostics-plugin"
const HAVE_PLUGIN = siblingPluginOrSkip(PLUGIN, { label: "lsp-guard-warnings" })
const CONFIG_ENV = "MINIMAL_AGENT_CONFIG_PATH"
const LIMIT_MB = 150

/** Answers `initialize`, then does what the `mode` file says on each pull. */
const SERVER = `
import { appendFileSync, readFileSync } from "node:fs"
setTimeout(() => process.exit(0), 30_000)
appendFileSync("pids", process.pid + "\\n")
let held
// macOS compresses idle pages, and ps does not count those.
setInterval(() => held?.fill(1), 200)
let input = Buffer.alloc(0)
const send = (id, result) => {
  const json = JSON.stringify({ jsonrpc: "2.0", id, result })
  process.stdout.write("Content-Length: " + json.length + "\\r\\n\\r\\n" + json)
}
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk])
  for (;;) {
    const end = input.indexOf("\\r\\n\\r\\n")
    if (end < 0) return
    const next = end + 4 + Number(input.toString("utf8", 16, end))
    if (input.length < next) return
    const { id, method } = JSON.parse(input.toString("utf8", end + 4, next))
    input = input.subarray(next)
    if (method === "initialize") send(id, { capabilities: {} })
    if (method !== "textDocument/diagnostic") continue
    const mode = readFileSync("mode", "utf8")
    if (mode === "large") held ??= Buffer.alloc(200 * 1024 * 1024, 1)
    if (mode !== "hang") send(id, { items: [] })
  }
})
`

// biome-ignore lint/suspicious/noControlCharactersInRegex: explicit ANSI strip
const strip = (s: string): string => s.replace(/\x1b\[[\d;]*m/g, "")

async function waitFor(condition: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms
  while (!condition()) {
    if (performance.now() > end) return false
    await Bun.sleep(20)
  }
  return true
}

describe.skipIf(!HAVE_PLUGIN)("diagnostics plugin warnings on the terminal", () => {
  let dir = ""
  let loader: PluginLoader
  const roots: string[] = []
  const originalConfig = process.env[CONFIG_ENV]
  const bus = createDiagnosticBus()
  const events: LogEvent[] = []
  const blocks: string[] = []
  let footer: string[] = []

  /** A temp TypeScript 7 project whose `tsc` is the fake server. */
  function project(name: string, mode: string): string {
    const root = join(dir, name)
    const bin = join(root, "node_modules", ".bin")
    const typescript = join(root, "node_modules", "typescript")
    mkdirSync(bin, { recursive: true })
    mkdirSync(typescript, { recursive: true })
    writeFileSync(join(typescript, "package.json"), JSON.stringify({ version: "7.0.0" }))
    writeFileSync(join(root, "tsconfig.json"), "{}")
    writeFileSync(join(root, "a.ts"), "export const a = 1\n")
    writeFileSync(join(root, "mode"), mode)
    writeFileSync(join(root, "server.mjs"), SERVER)
    writeFileSync(join(bin, "tsc"), `#!/bin/sh\nexec "${process.execPath}" server.mjs\n`)
    chmodSync(join(bin, "tsc"), 0o755)
    // An own format tool stops the search for a hoisted one.
    writeFileSync(join(root, "biome.json"), "{}")
    writeFileSync(join(bin, "biome"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(bin, "biome"), 0o755)
    roots.push(root)
    return root
  }

  const edit = (root: string) =>
    loader.hooks().emitChain("tool.didInvoke", {
      tool: "Edit",
      input: { file_path: join(root, "a.ts") },
      cwd: root,
      ok: true,
      filePath: join(root, "a.ts"),
      findings: [],
      notes: [],
    })

  beforeAll(async () => {
    const tmp = join(import.meta.dir, "..", "..", "..", "tmp")
    mkdirSync(tmp, { recursive: true })
    dir = realpathSync(mkdtempSync(join(tmp, "lsp-guard-")))
    const lspMemory = { limitMb: LIMIT_MB, checkIntervalMs: 1000 }
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ plugins: { diagnostics: { apple: false, lspMemory } } }),
    )
    process.env[CONFIG_ENV] = join(dir, "config.json")
    const plugins = join(dir, "plugins")
    mkdirSync(plugins)
    symlinkSync(join(SIBLING_REPO_ROOT, PLUGIN), join(plugins, PLUGIN))

    bus.on("*", (e) => events.push(e))
    new ScrollbackDiagnosticSink({ write: (s) => blocks.push(strip(s)) }).attach(bus)
    const surface = new TuiDiagnosticSurface()
    surface.bindSink({ setDiagnosticLines: (lines) => (footer = lines.map(strip)) })
    surface.attach(bus)
    loader = await PluginLoader.load({
      roots: { embedded: [plugins], user: [], project: [] },
      diagnostics: { sessionId: undefined, emit: (e: LogEvent) => bus.emit(e) } as never,
    })
  })

  afterAll(async () => {
    await loader?.dispose()
    for (const root of roots) {
      const log = join(root, "pids")
      if (!existsSync(log)) continue
      for (const pid of readFileSync(log, "utf8").trim().split("\n")) {
        try {
          process.kill(Number(pid), "SIGKILL")
        } catch {
          // The guard already stopped it.
        }
      }
    }
    if (dir) rmSync(dir, { recursive: true, force: true })
    if (originalConfig === undefined) delete process.env[CONFIG_ENV]
    else process.env[CONFIG_ENV] = originalConfig
  })

  it("shows a timeout one time, and the recovery clears the footer", async () => {
    const root = project("slow", "hang")
    await edit(root)
    expect(await waitFor(() => blocks.length > 0, 5000)).toBe(true)
    const text = `tsc did not answer in 1800 ms for ${root} and was stopped`
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toContain("diagnostics.lsp-timeout")
    expect(blocks[0]).toContain(text)
    expect(footer).toHaveLength(1)
    expect(footer[0]).toContain(text)

    writeFileSync(join(root, "mode"), "ok")
    await edit(root)
    expect(await waitFor(() => footer.length === 0, 10_000)).toBe(true)
    expect(events.at(-1)?.structuredData).toEqual({ server: "tsc", root, recovery: true })
    expect(blocks).toHaveLength(1)
  }, 40_000)

  it("keeps the footer warning of one root when another root recovers", async () => {
    blocks.length = 0
    const a = project("two-a", "hang")
    const b = project("two-b", "hang")
    // The hook can return before the pull timeout, so wait for each warning.
    await edit(a)
    expect(await waitFor(() => blocks.length === 1, 10_000)).toBe(true)
    await edit(b)
    expect(await waitFor(() => blocks.length === 2, 10_000)).toBe(true)
    expect(footer).toHaveLength(1)
    expect(footer[0]).toContain(` for ${b} `)

    writeFileSync(join(a, "mode"), "ok")
    await edit(a)
    expect(readFileSync(join(a, "pids"), "utf8").trim().split("\n")).toHaveLength(2)
    expect(footer).toHaveLength(1)
    expect(footer[0]).toContain(` for ${b} `)

    writeFileSync(join(b, "mode"), "ok")
    await edit(b)
    expect(await waitFor(() => footer.length === 0, 10_000)).toBe(true)
  }, 60_000)

  it("shows a memory stop one time, also after more edits and repeated events", async () => {
    blocks.length = 0
    const root = project("large", "large")
    await edit(root)
    expect(await waitFor(() => blocks.length > 0, 20_000)).toBe(true)
    expect(blocks[0]).toContain("diagnostics.lsp-memory")
    expect(blocks[0]).toMatch(/tsc used \d+ MB \(limit 150 MB\) for /)
    expect(blocks[0]).toContain(
      "TypeScript checks are off for this root until Minimal Agent restarts.",
    )
    expect(blocks[0]).toContain("Look for a tsconfig that covers too many files.")
    expect(blocks[0]).toContain("set plugins.diagnostics.lspMemory.limitMb.")
    expect(footer).toHaveLength(1)
    expect(footer[0]).toContain("diagnostics.lsp-memory: tsc used")

    // The plugin sends it once.
    for (let i = 0; i < 3; i++) await edit(root)
    expect(blocks).toHaveLength(1)
    expect(footer[0]).not.toContain("×")

    // The sinks fold it also when a plugin repeats it: 1 line, not 50 blocks.
    const warning = events.at(-1)
    if (!warning) throw new Error("no event")
    for (let i = 0; i < 50; i++) bus.emit(warning)
    expect(blocks.length).toBeLessThanOrEqual(2)
    expect(footer).toHaveLength(1)
  }, 40_000)
})
