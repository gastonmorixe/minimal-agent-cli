/**
 * Slash-command routing of the live REPL under the compact gate.
 *
 * 1. A host slash line (`/compact` and `/continue` fallbacks, a registry
 *    command) runs at once when no compact runs. While the
 *    {@link CompactGate} is active, it goes into the prompt queue as a
 *    `command` item, FIFO with the prompts, and the turn loop runs it later.
 * 2. Every `/compact` (registry or fallback) runs through
 *    {@link CompactGate.run}, so the loop starts no turn until it ends.
 * 3. A mid-turn drain takes only the prompts before the first queued
 *    command, so a queued command never goes to the model as text.
 *
 * Kept out of `repl-live-area.ts` for its `max-lines` budget.
 *
 * @module repl-compact-wiring
 */

import type { StatusBus } from "@minimal-agent/core/host/status-bus"
import { parseCommandLine } from "@minimal-agent/core/host-kit/command-registry"
import type { PromptSource } from "@minimal-agent/core/plugin-api/types/plugin"
import type { AbortBus } from "./bus/abort-bus.ts"
import { type CompactStreamDeps, startCompactFallback } from "./commands/compact-submit.ts"
import type { EnqueuePrompt, InjectMeta } from "./commands/dispatch-submit.ts"
import type { ReplAgentLike } from "./repl.ts"
import { CompactGate } from "./repl-compact-gate.ts"
import { admitPrompt } from "./repl-prompt-inject.ts"
import { rewindUxWish } from "./repl-rewind-flag.ts"

/** One item of the live prompt queue. `command` items are slash lines. */
export interface ReplQueueItem {
  text: string
  commitLines: string[]
  submittedAt?: string
  kind?: "command"
  schedule?: NonNullable<InjectMeta["schedule"]> & {
    firstQueuedAt?: number
    coalescedCount?: number
  }
  /** The raw plugin source of a `prompt.inject` emit. The turn of this item carries it. */
  injectSource?: string
  coalesceKey?: string
  /** Original editor text if the host rewrote it before recovery. */
  retryDraft?: string
  /** True when the inject must run in its own turn. Then a mid-turn drain stops before it. */
  ownTurn?: boolean
  /** Where the text came from. Only the typed prompts go back to the editor on an abort. */
  source?: PromptSource
  /** True while a rewind holds this typed row. The turn loop skips it. */
  held?: true
}

/** The slash commands that change the chat: only the user can run them. */
const REWIND_COMMAND_NAMES: ReadonlySet<string> = new Set(["rewind", "undo", "history-edit"])

/**
 * Tell if a command name is a line that changes the chat.
 *
 * @param name - The command name, with no `/`.
 * @returns True for `rewind`, `undo` and `history-edit`.
 */
export function isRewindCommandName(name: string): boolean {
  return REWIND_COMMAND_NAMES.has(name)
}

/**
 * Build one prompt item for the live queue. Kept here so the live area stays
 * under its `max-lines` gate.
 *
 * @param text - The prompt text.
 * @param commitLines - The scrollback lines of the submit.
 * @param submittedAt - The submit time. The default is now.
 * @param inject - The plugin fields of a `prompt.inject` emit, if any.
 * @param source - Where the text came from, if known.
 * @returns The queue item. It has `injectSource` only for a non-empty source,
 *   and `ownTurn` only when it is `true`.
 */
export function promptQueueItem(
  text: string,
  commitLines: string[],
  submittedAt?: Date,
  inject?: InjectMeta,
  source?: PromptSource,
): ReplQueueItem {
  const at = submittedAt ?? new Date()
  const schedule = inject?.schedule
  return {
    text,
    commitLines,
    submittedAt: at.toISOString(),
    ...(schedule
      ? { schedule: { ...schedule, firstQueuedAt: at.getTime(), coalescedCount: 0 } }
      : {}),
    ...(source ? { source } : {}),
    ...(inject?.injectSource ? { injectSource: inject.injectSource } : {}),
    ...(inject?.coalesceKey && !schedule ? { coalesceKey: inject.coalesceKey } : {}),
    ...(inject?.ownTurn === true ? { ownTurn: true as const } : {}),
  }
}

/** Collaborators from the live-area closure. */
export interface CompactWiringDeps {
  agent: Pick<ReplAgentLike, "agentCore" | "compact" | "noteSessionResumed">
  loader: {
    hasCommand(name: string): boolean
    listCommandInfo?(): { name: string; control?: boolean }[]
  } | null
  abortBus: AbortBus
  statusBus: StatusBus
  editor: { notifyTurnStart?(): void; notifyTurnEnd?(): void }
  queue: ReplQueueItem[]
  turnRunning: () => boolean
  /** True while a turn is open but its run did not start (the turn start hooks run). */
  turnOpening?: () => boolean
  persistQueue: () => void
  renderDecoration: () => void
  wakeWaiter: () => void
  writeNoticeLines: (lines: string[]) => void
  /** Formatter geometry and sinks for the fallback stream (read late). */
  compactStream: () => CompactStreamDeps
  /** Echo a submitted line into scrollback. */
  flushLine: (item: ReplQueueItem) => void
  enqueuePrompt: EnqueuePrompt
  /** Dispatch a registry command line and apply its result. */
  dispatch: (
    text: string,
    commitLines: string[],
    submittedAt?: Date,
    enqueue?: EnqueuePrompt,
  ) => Promise<void>
  /** The environment with the rewind switch. The default is `process.env`. */
  env?: Record<string, string | undefined>
}

/** The slash route of a line, or null for a plain prompt. */
type SlashRoute = "compact-fallback" | "continue-fallback" | "registry"

/** See the module doc. */
export interface CompactWiring {
  readonly gate: CompactGate
  /** Route a submitted line. Returns false when it is a plain prompt. */
  submitSlash(
    text: string,
    commitLines: string[],
    submittedAt?: Date,
    source?: string,
    inject?: InjectMeta,
  ): boolean
  /** Run a queued `command` item (the turn loop awaits it). */
  runQueued(item: ReplQueueItem): Promise<void>
  /** The loop-head wait: the waiter, or the end of the compact job. */
  idle(waiter: Promise<void>): Promise<void>
  /**
   * The number of leading queue items that a mid-turn drain may take. A slash
   * line or an inject with `ownTurn` stops the count.
   */
  takeable(): number
  /** Check explicit command intent against the current registry. Never infer it from text. */
  markRestored(): void
}

/**
 * Build the compact gate and the slash routing of one live REPL.
 *
 * @param deps - The live-area collaborators.
 * @returns The wiring.
 */
export function createCompactWiring(deps: CompactWiringDeps): CompactWiring {
  const { agent, loader, queue } = deps
  const gate = new CompactGate({
    core: () => agent.agentCore?.() ?? null,
    abortBus: deps.abortBus,
    turnRunning: deps.turnRunning,
    statusBus: deps.statusBus,
    queuedCount: () => queue.length,
    notifyWorkStart: () => deps.editor.notifyTurnStart?.(),
    notifyWorkEnd: () => deps.editor.notifyTurnEnd?.(),
    onChange: () => {
      deps.wakeWaiter()
      deps.renderDecoration()
    },
  })

  /** True when the registered command is a control command (N2: it switches target/credential). */
  const isControl = (name: string): boolean =>
    loader?.listCommandInfo?.().some((c) => c.name === name && c.control === true) === true

  /**
   * N2 / SPEC-FLEET-9: a control command runs only for the user. From an
   * injected prompt it is refused, with one notice and one refused
   * `control_action` record (the core writes it).
   */
  const refuseInject = (text: string, source: string): void => {
    const name = parseCommandLine(text)?.name ?? "command"
    deps.writeNoticeLines([
      `refused /${name} from an injected prompt: only the user can change the target`,
    ])
    const core = agent.agentCore?.()
    const sender = `inject:${source.length > 0 ? source : "unknown"}` as const
    core?.recordControlAction?.({
      action: "slash_command",
      sender,
      target: `/${name}`,
      decision: "refused",
      reason: "inject_source",
    })
  }

  /**
   * RW-165: a line that changes the chat (`rewind`, `undo`, `history-edit`)
   * runs only for the user. From an inject or a schedule it is refused with
   * one notice and does not run, whatever its arguments are. Else a recurring
   * prompt `/undo` changes the chat with no user.
   */
  const refuseRewind = (name: string): void => {
    deps.writeNoticeLines([
      `refused /${name} from an injected prompt: only the user can rewind the chat`,
    ])
  }

  const route = (text: string): SlashRoute | null => {
    const parsed = parseCommandLine(text)
    if (!parsed) return null
    const registered = loader?.hasCommand(parsed.name) === true
    if (parsed.name === "compact" && !registered && typeof agent.compact === "function") {
      return "compact-fallback"
    }
    if (
      parsed.name === "continue" &&
      !registered &&
      typeof agent.noteSessionResumed === "function"
    ) {
      return "continue-fallback"
    }
    return registered ? "registry" : null
  }

  const run = async (
    kind: SlashRoute,
    text: string,
    commitLines: string[],
    submittedAt?: Date,
    enqueue: EnqueuePrompt = deps.enqueuePrompt,
  ): Promise<void> => {
    const at = submittedAt ?? new Date()
    const echo = () => deps.flushLine({ text, commitLines, submittedAt: at.toISOString() })
    if (kind === "compact-fallback") {
      echo()
      const argv = parseCommandLine(text)?.argv ?? ""
      await gate.run(() =>
        startCompactFallback(argv, {
          compact: (opts) => agent.compact!(opts),
          writeNoticeLines: deps.writeNoticeLines,
          ...deps.compactStream(),
        }),
      )
      return
    }
    if (kind === "continue-fallback") {
      echo()
      agent.noteSessionResumed?.()
      enqueue("", [], submittedAt, "continue")
      return
    }
    if (parseCommandLine(text)?.name === "compact") {
      await gate.run(() => deps.dispatch(text, commitLines, submittedAt, enqueue))
      return
    }
    await deps.dispatch(text, commitLines, submittedAt, enqueue)
  }

  return {
    gate,
    submitSlash(text, commitLines, submittedAt, source, inject) {
      const kind = route(text)
      if (kind === null) return false
      const name = parseCommandLine(text)?.name ?? ""
      const injected = inject !== undefined || (source !== undefined && source !== "user")
      if (injected && kind === "registry" && isControl(name)) {
        refuseInject(text, source ?? "inject")
        return true
      }
      const rewindLine = kind === "registry" && isRewindCommandName(name)
      if (rewindLine && injected) {
        refuseRewind(name)
        return true
      }
      // A slash line in the turn start window waits for the turn to close. With
      // the rewind switch on, a rewind line of the user never waits in the
      // queue: it must stop the turn, and a compaction must answer it at once.
      const atOnce = rewindLine && rewindUxWish(deps.env)
      if (!atOnce && (inject?.schedule || gate.active() || deps.turnOpening?.() === true)) {
        const item = promptQueueItem(
          text,
          commitLines,
          submittedAt,
          inject,
          inject ? "inject" : undefined,
        )
        admitPrompt(queue, { ...item, kind: "command" })
        deps.persistQueue()
        deps.renderDecoration()
        if (inject?.schedule) deps.wakeWaiter()
        return true
      }
      void run(kind, text, commitLines, submittedAt).catch(() => {})
      return true
    },
    async runQueued(item) {
      const name = parseCommandLine(item.text)?.name ?? ""
      if (item.schedule && isControl(name)) {
        refuseInject(item.text, item.injectSource ?? "inject")
        return
      }
      // A row of the queue file: a schedule or an inject mark is not the user.
      const injected =
        item.schedule !== undefined || item.injectSource !== undefined || item.source === "inject"
      if (injected && isRewindCommandName(name) && route(item.text) === "registry") {
        refuseRewind(name)
        return
      }
      const at = item.submittedAt ? new Date(item.submittedAt) : undefined
      // The output of this command takes the place of the command, in order.
      // Only this dispatch gets this function, so another submit goes to the end.
      let place = 0
      const enqueue: EnqueuePrompt = (t, l, s, src, inj) =>
        deps.enqueuePrompt(t, l, s, src, inj, place++)
      try {
        await run(route(item.text) ?? "registry", item.text, item.commitLines, at, enqueue)
      } catch {
        // A failed command must not stop the turn loop.
      }
    },
    idle(waiter) {
      return gate.active() ? Promise.race([waiter, gate.whenIdle()]) : waiter
    },
    takeable() {
      // A slash line or an `ownTurn` inject is a barrier: it gets its own turn.
      const i = queue.findIndex((q) => q.kind === "command" || q.ownTurn === true)
      return i === -1 ? queue.length : i
    },
    markRestored() {
      for (const item of queue) {
        if (item.kind === "command" && (!item.schedule || route(item.text) === null)) {
          delete item.kind
        }
      }
    },
  }
}
