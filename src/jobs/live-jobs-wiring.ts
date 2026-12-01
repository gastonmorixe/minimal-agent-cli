/**
 * Connect the live background jobs UI (`./live-jobs-ui.ts`) and the `/bg`
 * and `/jobs` commands (`./jobs-commands.ts`) to one live-area REPL. Kept out
 * of `repl-live-area.ts` to keep that file under its line budget.
 *
 * @module jobs/live-jobs-wiring
 */

import { DEFAULT_PROMOTE_KEY, type PromoteKey } from "../config/terminal-config.ts"
import type { ReplAgentLike } from "../repl.ts"
import {
  type JobsCommandLoader,
  JobsCommands,
  type JobsOverlayEditor,
  registerJobsCommands,
} from "./jobs-commands.ts"
import { LiveJobsUi } from "./live-jobs-ui.ts"

/** What {@link wireLiveJobs} needs. */
export interface LiveJobsWiringDeps {
  agent: Pick<ReplAgentLike, "agentCore" | "toolCallTracker" | "subscribeEvents" | "renderInOrder">
  editor: JobsOverlayEditor
  /** The plugin loader, or `null`. With no loader there is no `/bg` or `/jobs`. */
  loader: JobsCommandLoader | null
  /** Write a block of transcript lines (on rows of their own). */
  writeBlock: (text: string) => void
  /** The promote key. `undefined`: the default (Ctrl+X). `null`: off. */
  promoteKey?: PromoteKey | null
  /** Repaint the decoration band of the REPL. */
  repaintDecoration: () => void
  columns: () => number
  rows: () => number
}

/** The live jobs wiring of one REPL. */
export interface LiveJobsWiring {
  /** Set the sink of the jobs footer line. */
  setFooterSink(sink: (lines: string[]) => void): void
  /** Stop everything. Call it when the REPL ends. */
  dispose(): void
}

/**
 * Build the live jobs UI. Call it BEFORE the live-area status controller is
 * built: it sets the promote label on the tool call tracker, which the tree
 * reads at construction.
 */
export function wireLiveJobs(deps: LiveJobsWiringDeps): LiveJobsWiring {
  const { agent, editor } = deps
  const inOrder = (step: () => void): void => {
    if (agent.renderInOrder) agent.renderInOrder(step)
    else step()
  }
  const ui = new LiveJobsUi({
    core: () => agent.agentCore?.() ?? null,
    tracker: agent.toolCallTracker?.() ?? null,
    captureStack: editor.captureStack?.() ?? null,
    promoteKey: deps.promoteKey === undefined ? DEFAULT_PROMOTE_KEY : deps.promoteKey,
    ...(agent.subscribeEvents
      ? { subscribeEvents: (listener) => agent.subscribeEvents?.(listener) ?? (() => {}) }
      : {}),
    writeLines: (lines) => inOrder(() => deps.writeBlock(`${lines.join("\n")}\n`)),
    columns: deps.columns,
  })
  const commands = new JobsCommands({
    ui,
    editor,
    columns: deps.columns,
    rows: deps.rows,
    repaintDecoration: deps.repaintDecoration,
  })
  const unregister = deps.loader ? registerJobsCommands(deps.loader, commands) : () => {}
  return {
    setFooterSink: (sink) => ui.setFooterSink(sink),
    dispose: () => {
      unregister()
      commands.dispose()
      ui.dispose()
    },
  }
}
