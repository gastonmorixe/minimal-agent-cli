/**
 * The host slash commands of background jobs (PROPOSAL 10.1, 10.3):
 *
 * - `/bg` moves a running call to the background. It works with no key.
 *   One promotable call: promote it. Several: list them with their numbers
 *   and ids. `/bg <n>`, `/bg <tool>` or `/bg <call id>` picks one, and
 *   `/bg all` promotes every promotable call.
 * - `/jobs` opens the jobs overlay (`ui/jobs/overlay.ts`), a modal like the
 *   queue navigation: Up and Down select, `s` stops the selected job, `S`
 *   stops all, each after a `y` confirm, Esc closes. With no background
 *   provider, or no job, it prints `No background jobs.`
 *
 * @module jobs/jobs-commands
 */

import { Facility, getDiagnosticBus, Severity } from "@minimal-agent/core/host/diagnostics"
import type { CommandResult, ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"

import type { InputCaptureStack } from "../input/input-capture-stack.ts"
import { ansiStyle as c } from "../terminal-kit/ansi.ts"
import {
  activeJobs,
  createJobsOverlay,
  type JobsOverlayState,
  jobsOverlayKey,
  refreshJobsOverlay,
} from "../ui/jobs/overlay.ts"
import { renderJobsOverlay } from "../ui/jobs/overlay-render.ts"
import { jobRowOf, type LiveJobsUi } from "./live-jobs-ui.ts"

/** The text of `/jobs` with no background job. */
export const NO_JOBS_TEXT = "No background jobs."

/** The text of `/bg` with no promotable call. */
export const NOTHING_TO_PROMOTE_TEXT = "No running call can move to the background now."

/** The owner id of the jobs overlay (editor overlay and capture stack). */
export const JOBS_OVERLAY_OWNER = "host:jobs"

/** The editor slice the jobs overlay drives. */
export interface JobsOverlayEditor {
  setDecorationLines?(lines: string[]): void
  openOverlay?(owner: string): void
  closeOverlay?(owner: string): void
  captureStack?(): InputCaptureStack
}

/** What the jobs commands need. */
export interface JobsCommandsDeps {
  ui: LiveJobsUi
  editor: JobsOverlayEditor
  /** Terminal size. */
  columns: () => number
  rows: () => number
  /** Repaint the decoration band of the REPL after the overlay closes. */
  repaintDecoration: () => void
  /** Wall clock. Default `Date.now`. */
  now?: () => number
}

function notice(lines: string[]): CommandResult {
  return { kind: "notice", lines }
}

/** Run `/bg` with the argument text. */
export async function runBgCommand(ui: LiveJobsUi, argv: string): Promise<CommandResult> {
  const calls = ui.promotableCalls()
  if (calls.length === 0) return notice([c.dim(NOTHING_TO_PROMOTE_TEXT)])
  const arg = argv.trim()
  let picked: typeof calls
  if (arg === "") {
    if (calls.length > 1) {
      return notice([
        `${calls.length} running calls can move to the background:`,
        ...calls.map((call, i) => `  ${i + 1}  ${call.tool}  ${c.dim(call.callId)}`),
        c.dim("Use /bg <n>, /bg <tool>, /bg <id> or /bg all."),
      ])
    }
    picked = calls
  } else if (arg === "all") {
    picked = calls
  } else {
    const n = /^\d+$/.test(arg) ? Number(arg) : Number.NaN
    const byIndex = Number.isInteger(n) ? calls[n - 1] : undefined
    const byId = calls.find((call) => call.callId === arg)
    const byTool = calls.filter((call) => call.tool.toLowerCase() === arg.toLowerCase())
    const one = byIndex ?? byId ?? (byTool.length === 1 ? byTool[0] : undefined)
    if (one === undefined) {
      const why = byTool.length > 1 ? `more than one ${arg} call runs` : `no running call ${arg}`
      return { kind: "error", message: `/bg: ${why}. Use /bg to list them.` }
    }
    picked = [one]
  }
  const refusals: string[] = []
  for (const call of picked) {
    const why = await ui.promote(call.callId, "/bg")
    if (why !== null && why !== "already-settled") refusals.push(`${call.tool}: ${why}`)
  }
  if (refusals.length === 0) return { kind: "none" }
  return notice(refusals.map((text) => c.dim(`not moved to background (${text})`)))
}

/** The open `/jobs` overlay: its state and its teardown. */
class JobsOverlaySession {
  private state: JobsOverlayState
  private readonly release: Array<() => void> = []
  private closed = false

  constructor(
    private readonly deps: JobsCommandsDeps,
    jobs: Parameters<typeof createJobsOverlay>[0],
  ) {
    this.state = createJobsOverlay(jobs)
    const { editor, ui } = deps
    editor.openOverlay?.(JOBS_OVERLAY_OWNER)
    const stack = editor.captureStack?.()
    if (stack) this.release.push(stack.push(JOBS_OVERLAY_OWNER, (key) => this.onKey(key)))
    const now = deps.now ?? Date.now
    this.release.push(
      ui.onJobList((list) => {
        this.state = refreshJobsOverlay(
          this.state,
          list.map((job) => jobRowOf(job, now())),
        )
        this.paint()
      }),
    )
    this.paint()
  }

  /** True while the overlay is open. */
  isOpen(): boolean {
    return !this.closed
  }

  /** Close the overlay and give the input line back. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const off of this.release.splice(0)) off()
    this.deps.editor.setDecorationLines?.([])
    this.deps.editor.closeOverlay?.(JOBS_OVERLAY_OWNER)
    this.deps.repaintDecoration()
  }

  /**
   * The overlay is modal: it claims every key but a letter chord, so the
   * promote key under it still works (PROPOSAL 10.1 step 4).
   */
  onKey(key: string): boolean {
    if (this.closed || /^(Ctrl|Alt)\+[A-Z]$/.test(key)) return false
    const step = jobsOverlayKey(this.state, key)
    this.state = step.state
    const effect = step.effect
    if (effect?.kind === "close") {
      this.close()
      return true
    }
    const client = this.deps.ui.jobs()
    if (effect?.kind === "stop") void client?.stop(effect.id, "user stop (/jobs)")
    if (effect?.kind === "stopAll") {
      for (const job of activeJobs(this.state)) void client?.stop(job.id, "user stop all (/jobs)")
    }
    this.paint()
    return true
  }

  private paint(): void {
    if (this.closed) return
    const rows = Math.max(3, Math.floor(this.deps.rows() / 2))
    this.deps.editor.setDecorationLines?.(
      renderJobsOverlay(this.state, { columns: this.deps.columns(), rows }),
    )
  }
}

/** The `/bg` and `/jobs` commands of one REPL. */
export class JobsCommands {
  private overlay: JobsOverlaySession | null = null

  constructor(private readonly deps: JobsCommandsDeps) {}

  /** Run `/jobs`. */
  async runJobs(): Promise<CommandResult> {
    const client = this.deps.ui.jobs()
    if (client === undefined) return notice([c.dim(NO_JOBS_TEXT)])
    const list = await client.list()
    if (list.length === 0) return notice([c.dim(NO_JOBS_TEXT)])
    this.overlay?.close()
    const now = (this.deps.now ?? Date.now)()
    this.overlay = new JobsOverlaySession(
      this.deps,
      list.map((job) => jobRowOf(job, now)),
    )
    return { kind: "none" }
  }

  /** True while the `/jobs` overlay is open. */
  overlayOpen(): boolean {
    return this.overlay?.isOpen() === true
  }

  /** Close the overlay (REPL teardown). */
  dispose(): void {
    this.overlay?.close()
    this.overlay = null
  }

  /** Run `/bg`. */
  runBg(argv: string): Promise<CommandResult> {
    return runBgCommand(this.deps.ui, argv)
  }
}

/** The loader slice that registers host commands. */
export interface JobsCommandLoader {
  registerHostCommand(cmd: ResolvedCommand): boolean
}

/** The live commands of each loader. A REPL sets them and clears them at its end. */
const currentByLoader = new WeakMap<JobsCommandLoader, JobsCommands>()
/** The loaders that have `/bg` and `/jobs`. The loader keeps the first of a name. */
const registered = new WeakSet<JobsCommandLoader>()

/**
 * Register `/bg` and `/jobs` on `loader` (once per loader) and make
 * `commands` the live ones. The registered commands read the live ones at
 * each call, so a later REPL on the same loader reuses them. Returns the
 * function that clears the live ones: then `/bg` and `/jobs` say there is
 * nothing to show.
 */
export function registerJobsCommands(
  loader: JobsCommandLoader,
  commands: JobsCommands,
): () => void {
  currentByLoader.set(loader, commands)
  if (!registered.has(loader)) {
    registered.add(loader)
    const live = (): JobsCommands | undefined => currentByLoader.get(loader)
    const register = (cmd: ResolvedCommand): void => {
      if (loader.registerHostCommand(cmd)) return
      // The loader keeps the first command of a name: a plugin has `/<name>`.
      warnCommandTaken(cmd.spec.name)
    }
    register(
      hostCommand("bg", "Move a running tool call to the background", async (argv) => {
        const cmds = live()
        return cmds ? cmds.runBg(argv) : notice([c.dim(NOTHING_TO_PROMOTE_TEXT)])
      }),
    )
    register(
      hostCommand("jobs", "Show and stop background jobs", async () => {
        const cmds = live()
        return cmds ? cmds.runJobs() : notice([c.dim(NO_JOBS_TEXT)])
      }),
    )
  }
  return () => {
    if (currentByLoader.get(loader) === commands) currentByLoader.delete(loader)
  }
}

/** The diagnostic source of the host command warnings. */
export const JOBS_COMMAND_SOURCE = "jobs-commands"

/** One warning: a plugin already has the command `/name`, so the host one is not used. */
function warnCommandTaken(name: string): void {
  getDiagnosticBus().emit({
    ts: Date.now(),
    severity: Severity.Warning,
    facility: Facility.User,
    source: JOBS_COMMAND_SOURCE,
    message: `/${name}: a plugin already has this command, so the host /${name} (background jobs) is not available.`,
  })
}

function hostCommand(
  name: string,
  summary: string,
  run: (argv: string) => Promise<CommandResult>,
): ResolvedCommand {
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: { name, summary, handler: { type: "module", path: "", export: "default" } },
    invoke: (ctx) => run(ctx.argv),
  }
}
