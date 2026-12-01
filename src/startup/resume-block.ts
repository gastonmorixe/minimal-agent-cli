/**
 * The interactive `--resume` block: the resume header, the replay of the
 * prior conversation to scrollback, the unsent draft hint and the unfinished
 * turn hint. Moved out of `main.ts` to keep that file under its line budget.
 * No behavior change.
 *
 * @module startup/resume-block
 */

import type { Message } from "@minimal-agent/core/sdk/messages"
import { toolPresentationMap } from "../plugins-ui/tool-presentation.ts"
import { buildResumeHeader, type ReplayOptions, replayToScrollback } from "../session-replay.ts"
import { c } from "../ui/style/ansi.ts"
import { type ResumeState, unfinishedTurnHint } from "./resume-load.ts"

/** What {@link emitResumeBlock} needs. */
export interface ResumeBlockInput {
  /** The resumed session id, or `null` (no resume). */
  readonly resumeSid: string | null
  /** True when the run is an interactive resume (see `resume-mode.ts`). */
  readonly interactive: boolean
  readonly model: string
  /** The full display history. Empty: the model path is replayed instead. */
  readonly displayMessages: Message[]
  /** The model-facing history. */
  readonly initialMessages: Message[]
  /** The unsent draft of the session, or `null`. */
  readonly pendingDraft: string | null
  /** The checkpoint of an unfinished last turn, or `null`. */
  readonly roundCheckpoint: ResumeState["roundCheckpoint"]
  /** Replay options. The tool presentation map is added here. */
  readonly replay: Omit<ReplayOptions, "toolPresentation">
}

/**
 * Write the resume block to stdout BEFORE the live-area compositor mounts,
 * so the history lands in normal terminal scrollback and the pinned editor
 * appears underneath it. It also runs when `pendingDraft` is set but the
 * history is empty (a session aborted before any assistant turn ended): there
 * is nothing to replay, but the header and the draft hint still paint. The
 * replay uses the FULL display history (not the compact-aware model path), so
 * the user still sees the turns from before a compact.
 */
export async function emitResumeBlock(input: ResumeBlockInput): Promise<void> {
  const { pendingDraft, roundCheckpoint } = input
  const messages = input.displayMessages.length > 0 ? input.displayMessages : input.initialMessages
  if (!input.interactive || (messages.length === 0 && pendingDraft === null)) return
  const stdoutSink = { write: (s: string) => process.stdout.write(s) }
  stdoutSink.write(
    buildResumeHeader({
      sid: input.resumeSid as string,
      turns: messages.length,
      model: input.model,
    }),
  )
  if (messages.length > 0) {
    // Tool presentation map (icon + color) for replay: the CLI's static
    // map (S41). Core tool definitions carry no cosmetic fields (S29).
    await replayToScrollback(messages, stdoutSink, {
      ...input.replay,
      toolPresentation: toolPresentationMap(),
    })
    stdoutSink.write("\n")
  }
  if (pendingDraft !== null) {
    // One-line dim hint directly above where the live editor will
    // mount. The draft text itself is NOT painted here, the editor's
    // own prefilled buffer is the visual proof. Keeping this compact
    // avoids a heavy strikethrough echo for multi-KB drafts (the
    // motivating session in #0ef10a76 had a 4222-char draft).
    stdoutSink.write(
      `  ${c.dim("──")} ${c.dim("unsent draft restored to input · press Enter to send, or edit")} ${c.dim("──")}\n\n`,
    )
  }
  // An unfinished turn waits for the user (`/continue` or a new message).
  if (roundCheckpoint !== null) stdoutSink.write(unfinishedTurnHint(roundCheckpoint))
}
