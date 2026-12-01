/**
 * `/bg` and `/jobs` with a fake core and a fake jobs client (PROPOSAL 10.1,
 * 10.3, 10.5).
 */

import { afterEach, describe, expect, it } from "bun:test"
import { getDiagnosticBus, type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"
import type { CommandResult, ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { DEFAULT_PROMOTE_KEY } from "../config/terminal-config.ts"
import { InputCaptureStack } from "../input/input-capture-stack.ts"
import { ToolCallTracker } from "../ui/status/tool-calls.ts"
import {
  JOBS_COMMAND_SOURCE,
  JOBS_OVERLAY_OWNER,
  JobsCommands,
  NO_JOBS_TEXT,
  NOTHING_TO_PROMOTE_TEXT,
  registerJobsCommands,
} from "./jobs-commands.ts"
import {
  type FakeCall,
  type FakeCoreOptions,
  fakeCore,
  fakeJob,
  settle,
} from "./live-jobs.fixtures.ts"
import { LiveJobsUi } from "./live-jobs-ui.ts"

let cleanup: Array<() => void> = []
afterEach(() => {
  for (const off of cleanup.splice(0)) off()
})

function harness(opts: FakeCoreOptions) {
  const fake = fakeCore(opts)
  const stack = new InputCaptureStack()
  const decoration: string[][] = []
  const overlays: string[] = []
  const ui = new LiveJobsUi({
    core: () => fake.core,
    tracker: new ToolCallTracker(),
    captureStack: stack,
    promoteKey: DEFAULT_PROMOTE_KEY,
    subscribeEvents: fake.subscribeEvents,
    writeLines: () => {},
    columns: () => 100,
  })
  const editor = {
    setDecorationLines: (lines: string[]) => decoration.push(lines.map((l) => stripAnsi(l))),
    openOverlay: (owner: string) => overlays.push(`open ${owner}`),
    closeOverlay: (owner: string) => overlays.push(`close ${owner}`),
    captureStack: () => stack,
  }
  const commands = new JobsCommands({
    ui,
    editor,
    columns: () => 100,
    rows: () => 24,
    repaintDecoration: () => {},
    now: () => 60_000,
  })
  const registry: ResolvedCommand[] = []
  const loader = {
    registerHostCommand: (cmd: ResolvedCommand) => {
      registry.push(cmd)
      return true
    },
  }
  const unregister = registerJobsCommands(loader, commands)
  cleanup.push(() => {
    unregister()
    commands.dispose()
    ui.dispose()
  })
  const run = (name: string, argv = ""): Promise<CommandResult> => {
    const cmd = registry.find((c) => c.spec.name === name)
    if (!cmd) throw new Error(`no /${name}`)
    return cmd.invoke({ name, argv, rawLine: `/${name} ${argv}` } as never)
  }
  return { fake, stack, decoration, overlays, commands, run, registry }
}

function noticeText(result: CommandResult): string {
  return result.kind === "notice" ? (result.lines ?? []).map((l) => stripAnsi(l)).join("\n") : ""
}

const TWO: FakeCall[] = [
  { callId: "toolu_a", tool: "Bash", promotable: true },
  { callId: "toolu_b", tool: "Grep", promotable: true },
]

describe("/bg", () => {
  it("registers /bg and /jobs", () => {
    const h = harness({})
    expect(h.registry.map((c) => c.spec.name)).toEqual(["bg", "jobs"])
  })

  it("with no promotable call says so and promotes nothing", async () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Write", promotable: false }] })
    expect(noticeText(await h.run("bg"))).toBe(NOTHING_TO_PROMOTE_TEXT)
    expect(h.fake.promotes).toEqual([])
  })

  it("with one promotable call promotes it", async () => {
    const h = harness({ calls: [{ callId: "t1", tool: "Bash", promotable: true }] })
    expect((await h.run("bg")).kind).toBe("none")
    expect(h.fake.promotes).toEqual(["t1"])
  })

  it("with several lists them with their ids and promotes nothing", async () => {
    const h = harness({ calls: TWO })
    const text = noticeText(await h.run("bg"))
    expect(text).toContain("1  Bash  toolu_a")
    expect(text).toContain("2  Grep  toolu_b")
    expect(h.fake.promotes).toEqual([])
  })

  it("picks one by number, tool or id, or all", async () => {
    const h = harness({ calls: TWO })
    await h.run("bg", "2")
    await h.run("bg", "bash")
    await h.run("bg", "toolu_b")
    await h.run("bg", "all")
    expect(h.fake.promotes).toEqual(["toolu_b", "toolu_a", "toolu_b", "toolu_a", "toolu_b"])
  })

  it("an unknown pick is an error", async () => {
    const h = harness({ calls: TWO })
    expect((await h.run("bg", "Fetch")).kind).toBe("error")
  })
})

describe("/jobs", () => {
  it("with no background provider prints the no-jobs text", async () => {
    const h = harness({ jobs: null })
    expect(noticeText(await h.run("jobs"))).toBe(NO_JOBS_TEXT)
  })

  it("with an empty job list prints the no-jobs text", async () => {
    const h = harness({ jobs: [] })
    expect(noticeText(await h.run("jobs"))).toBe(NO_JOBS_TEXT)
  })

  it("opens the overlay, stops a job after a confirm, and closes on Esc", async () => {
    const h = harness({
      jobs: [fakeJob("j7", "running"), fakeJob("j8", "running"), fakeJob("j6", "done")],
    })
    expect((await h.run("jobs")).kind).toBe("none")
    expect(h.overlays).toEqual([`open ${JOBS_OVERLAY_OWNER}`])
    expect(h.commands.overlayOpen()).toBe(true)
    expect(h.decoration.at(-1)?.[0]).toContain("Jobs (2 running, 1 finished)")
    // The newest running job is selected first: j8.
    expect(h.stack.dispatch("s")).toBe(true)
    expect(h.fake.stops).toEqual([])
    h.stack.dispatch("y")
    await settle()
    expect(h.fake.stops).toEqual(["j8"])
    expect(h.stack.dispatch("Escape")).toBe(true)
    expect(h.commands.overlayOpen()).toBe(false)
    expect(h.overlays.at(-1)).toBe(`close ${JOBS_OVERLAY_OWNER}`)
    expect(h.decoration.at(-1)).toEqual([])
    expect(h.stack.depth()).toBe(0)
  })

  it("S then y stops every running job", async () => {
    const h = harness({ jobs: [fakeJob("j1", "running"), fakeJob("j2", "running")] })
    await h.run("jobs")
    h.stack.dispatch("S")
    h.stack.dispatch("y")
    await settle()
    expect([...h.fake.stops].sort()).toEqual(["j1", "j2"])
  })

  it("lets the promote key pass through to the promote capture", async () => {
    const h = harness({ jobs: [fakeJob("j1", "running")] })
    await h.run("jobs")
    expect(h.stack.dispatch("Ctrl+X")).toBe(false)
  })

  it("after the REPL ends, the commands say there is nothing", async () => {
    const h = harness({ calls: TWO, jobs: [fakeJob("j1", "running")] })
    for (const off of cleanup.splice(0)) off()
    expect(noticeText(await h.run("jobs"))).toBe(NO_JOBS_TEXT)
    expect(noticeText(await h.run("bg"))).toBe(NOTHING_TO_PROMOTE_TEXT)
  })
})

describe("a plugin already has /bg or /jobs", () => {
  /** Register on a loader that refuses the names in `taken`. Returns the warnings. */
  function registerWith(taken: string[]) {
    const fake = fakeCore({})
    const ui = new LiveJobsUi({
      core: () => fake.core,
      tracker: null,
      captureStack: null,
      promoteKey: DEFAULT_PROMOTE_KEY,
      writeLines: () => {},
      columns: () => 100,
    })
    const commands = new JobsCommands({
      ui,
      editor: {},
      columns: () => 100,
      rows: () => 24,
      repaintDecoration: () => {},
    })
    const warnings: LogEvent[] = []
    const off = getDiagnosticBus().on(
      (event) => event.source === JOBS_COMMAND_SOURCE,
      (event) => warnings.push(event),
    )
    const loader = { registerHostCommand: (cmd: ResolvedCommand) => !taken.includes(cmd.spec.name) }
    const unregister = registerJobsCommands(loader, commands)
    cleanup.push(() => {
      off()
      unregister()
      commands.dispose()
      ui.dispose()
    })
    return { loader, commands, warnings, unregister }
  }

  it("warns once for each refused name, at Warning severity, naming the command", () => {
    const h = registerWith(["bg"])
    expect(h.warnings).toHaveLength(1)
    expect(h.warnings[0]?.severity).toBe(Severity.Warning)
    expect(h.warnings[0]?.message).toContain("/bg")
    expect(h.warnings[0]?.message).toContain("plugin")
  })

  it("warns for both names when both are taken", () => {
    const h = registerWith(["bg", "jobs"])
    expect(h.warnings.map((w) => (w.message.includes("/jobs") ? "jobs" : "bg")).sort()).toEqual([
      "bg",
      "jobs",
    ])
  })

  it("does not warn when the loader takes both", () => {
    expect(registerWith([]).warnings).toEqual([])
  })

  it("does not warn again when a later REPL reuses the same loader", () => {
    const h = registerWith(["bg"])
    const again = registerJobsCommands(h.loader, h.commands)
    expect(h.warnings).toHaveLength(1)
    again()
  })
})
