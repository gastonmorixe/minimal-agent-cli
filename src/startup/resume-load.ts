/**
 * Load a saved session for `--resume`.
 *
 * `main()` resolves the session id first. This module reads the session
 * JSONL and its optional `<sid>.tasks.jsonl` sidecar. It returns every value
 * the agent seed and the scrollback replay need, plus the `resume` startup
 * row text. It prints nothing. A read error throws, and `main()` reports it.
 *
 * @module startup/resume-load
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { RoundCheckpoint } from "@minimal-agent/core"
import { parseReplaySidecarTasks } from "@minimal-agent/core/host/session-replay-sidecar"
import {
  compactDisplayBoundaries,
  lastThinkingPolicy,
  lastTurnRoundCheckpoint,
  loadSession,
  type ThinkingPolicyRecord,
} from "@minimal-agent/core/host/session-restore"
import type { SidebandReader } from "@minimal-agent/core/host/sideband"
import { lastAdvertisedModeFromHistory, type ModeManager } from "@minimal-agent/core/host-kit/modes"
import { resolveSessionsDir } from "@minimal-agent/core/plugin-api/utils/agent-paths"
import type { Message, ToolUseBlock } from "@minimal-agent/core/sdk/messages"
import { pendingRewindNote } from "../repl-rewind.ts"
import { rewindUxWish } from "../repl-rewind-flag.ts"
import {
  type ReplayRewindMarker,
  rewindMarkersFromRecords,
  toolDisplaysFromRecords,
  userTimestampsFromRecords,
} from "../session-replay.ts"
import type { ReplaySidecarTask } from "../session-replay-derivers.ts"
import { c } from "../ui/style/ansi.ts"

/** Live transcript presentation overrides for one tool result. */
export interface ResumedToolDisplay {
  display?: string
  displayHeader?: string
  displayFooter?: string
}

/** Everything a `--resume` run takes from the saved session. */
export interface ResumeState {
  /** Model-facing history (compact-aware fold). Seeds the new agent. */
  readonly initialMessages: Message[]
  /**
   * Full transcript for UI replay. It ignores durable compact checkpoints,
   * so it can be longer than {@link initialMessages}.
   */
  readonly displayMessages: Message[]
  /** Compact boundaries in the display transcript, for the replay. */
  readonly compactBoundaries: ReturnType<typeof compactDisplayBoundaries>
  /** Past rewinds and undos in the display transcript, for the replay. */
  readonly rewindMarkers: readonly ReplayRewindMarker[]
  /**
   * The note of a rewind or an undo that no user message took to the model:
   * one entry for `addSessionContext`, or none.
   */
  readonly pendingRewindNote: readonly { text: string; position: "after" }[]
  /**
   * Trailing user message that was submitted but never got a reply.
   * `loadSession` takes it out of the history, so the API never sees a
   * `[..., user, user]` sequence. The REPL puts it back in the editor.
   */
  readonly pendingDraft: string | null
  /**
   * tool_use_id → epoch ms of the assistant record that held the
   * tool_use block. The replayed tool headers show this time, not the
   * replay time.
   */
  readonly toolStartTimes: Map<string, number>
  /**
   * Per-message timestamps, index-parallel to {@link initialMessages}. The
   * replay stamps each `<mode-change>` chip with them.
   */
  readonly userTimestamps: (Date | null)[]
  /**
   * tool_use_id → live transcript presentation overrides, so plugin
   * renders (Edit's diff, the Tasks tree) survive `--resume`.
   */
  readonly toolDisplays: Map<string, ResumedToolDisplay>
  /**
   * Last round checkpoint of an unfinished turn (S50), or null when the
   * last turn settled. The resumed run never continues that turn by
   * itself: `/continue` in the REPL resumes it at round `round + 1`, and a
   * new message starts a new turn instead.
   */
  readonly roundCheckpoint: RoundCheckpoint | null
  /** Newest persisted thinking-history policy record, when present. */
  readonly initialThinkingPolicy?: ThinkingPolicyRecord
  /** Text for the `resume` startup row. */
  readonly banner: string
}

/**
 * Session-open seed fields carried from {@link ResumeState} (unfinished-turn
 * checkpoint and persisted thinking-history latch).
 */
export function resumeSeedDeps(
  state: Pick<ResumeState, "roundCheckpoint" | "initialThinkingPolicy"> | null,
): {
  initialCheckpoint?: RoundCheckpoint
  initialThinkingPolicy?: ThinkingPolicyRecord
} {
  if (!state) return {}
  return {
    ...(state.roundCheckpoint ? { initialCheckpoint: state.roundCheckpoint } : {}),
    ...(state.initialThinkingPolicy ? { initialThinkingPolicy: state.initialThinkingPolicy } : {}),
  }
}

/**
 * The scrollback hint above the editor for a resumed session whose last
 * turn is unfinished. Nothing runs until the user acts.
 *
 * @param checkpoint - the unfinished turn's last round checkpoint.
 * @returns one dim line, with its trailing blank line.
 */
export function unfinishedTurnHint(checkpoint: RoundCheckpoint): string {
  const text = `unfinished turn (stopped after round ${checkpoint.round}) · /continue to resume it, or send a message`
  return `  ${c.dim("──")} ${c.dim(text)} ${c.dim("──")}\n\n`
}

/**
 * Read the saved session `resumeSid` and build its {@link ResumeState}.
 *
 * @param resumeSid - the resolved session id.
 * @param env - environment for the sessions directory lookup.
 * @param sideband - the sideband reader of the loader, for the Task display cut.
 * @returns the resume state. Throws when the session cannot be read.
 */
export function loadResumeState(
  resumeSid: string,
  env: NodeJS.ProcessEnv,
  sideband?: SidebandReader,
): ResumeState {
  const loaded = loadSession(resumeSid, undefined, { sideband })
  // With the rewind switch off, a past rewind adds no row and no note.
  const on = rewindUxWish(env)
  const rewindNote = on ? pendingRewindNote(loaded.records) : null
  const initialMessages = loaded.messages
  const pendingDraft = loaded.pendingDraft

  // The assistant record's `ts` is the moment the live REPL drew the `╭`
  // header. The tool runs shortly after. This is close enough for the
  // "when did this happen" hint.
  const toolStartTimes = new Map<string, number>()
  for (const r of loaded.records) {
    if (r.kind !== "assistant") continue
    const ms = Date.parse(r.ts)
    if (Number.isNaN(ms)) continue
    for (const blk of r.content) {
      if (blk.type === "tool_use") toolStartTimes.set((blk as ToolUseBlock).id, ms)
    }
  }

  // The `<sid>.tasks.jsonl` sidecar lets the Task deriver render old task
  // calls with full styling and per-call status. It is best-effort: a
  // missing or malformed file gives a null sidecar, and the deriver then
  // takes the structural path. `parseReplaySidecarTasks` mirrors the tasks
  // plugin's parser, so the host never imports the plugin.
  const sidecarPath = join(resolveSessionsDir(env), `${resumeSid}.tasks.jsonl`)
  let sidecarTasks: ReplaySidecarTask[] | null = null
  try {
    if (existsSync(sidecarPath)) {
      sidecarTasks = parseReplaySidecarTasks(readFileSync(sidecarPath, "utf8"))
    }
  } catch {
    sidecarTasks = null
  }

  const droppedNote =
    loaded.dropped.length > 0
      ? ` ${c.dim(`(dropped ${loaded.dropped.length} corrupt line(s))`)}`
      : ""
  const repairNote = loaded.repaired ? ` ${c.dim("(repaired trailing turn)")}` : ""
  // Show the draft restore in the startup tree too, so a user who reads
  // only the banner knows why the editor is not empty.
  const draftNote = pendingDraft !== null ? ` ${c.dim("(unsent draft restored)")}` : ""
  const roundCheckpoint = lastTurnRoundCheckpoint(loaded.records)
  const initialThinkingPolicy = lastThinkingPolicy(loaded.records)
  const continueNote = roundCheckpoint !== null ? ` ${c.dim("(unfinished turn)")}` : ""
  const banner = `resume ${c.cyan(resumeSid)} ${c.dim(`(${initialMessages.length} message(s))`)}${repairNote}${droppedNote}${draftNote}${continueNote}`

  return {
    initialMessages,
    displayMessages: loaded.displayMessages,
    compactBoundaries: compactDisplayBoundaries(loaded.records),
    rewindMarkers: on ? rewindMarkersFromRecords(loaded.records) : [],
    pendingRewindNote: rewindNote === null ? [] : [{ text: rewindNote, position: "after" }],
    pendingDraft,
    toolStartTimes,
    userTimestamps: userTimestampsFromRecords(loaded.records),
    toolDisplays: toolDisplaysFromRecords(loaded.records, {
      sidecarTasks,
      ...(sideband === undefined ? {} : { sideband }),
    }),
    roundCheckpoint,
    ...(initialThinkingPolicy ? { initialThinkingPolicy } : {}),
    banner,
  }
}

/**
 * Rehydrate the last advertised mode id of `modeManager` from the resumed
 * history, so the first consume after resume does not emit again a mode
 * attachment that the model already saw. With no manager: nothing.
 *
 * @param modeManager - the mode manager of the run, if any.
 * @param messages - the resumed model history.
 * @param sideband - the sideband reader of the loader, to find the mode tags.
 */
export function primeModeFromHistory(
  modeManager: Pick<ModeManager, "primeLastAdvertised"> | null | undefined,
  messages: ReadonlyArray<Message>,
  sideband: SidebandReader,
): void {
  modeManager?.primeLastAdvertised(lastAdvertisedModeFromHistory(messages, sideband))
}
