/**
 * One automatic recovery for a rejected prompt in the live REPL.
 *
 * @module repl-overflow
 */

import { tryRecoverContextExceeded } from "@minimal-agent/core/host/context-exceeded-recovery"
import { parseContextLengthExceededError } from "@minimal-agent/core/host/model-error"
import {
  type CompactStreamDeps,
  createCompactStream,
  endQuietly,
} from "./commands/compact-submit.ts"
import type { ReplAgentLike } from "./repl.ts"
import type { CompactGate } from "./repl-compact-gate.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"
import { type AbortDeps, restoreFailedPrompt } from "./repl-turn-record.ts"
import { contextNoticeText, errorText } from "./startup/core-text.ts"
import { c } from "./ui/style/ansi.ts"
import { formatTurnError } from "./ui/turn-error.ts"

/** Dependencies of the error path. The queue keeps the original submit until the retry ends. */
interface FailureContext {
  agent: ReplAgentLike
  guard: import("./repl-turn-record.ts").RecoveryGuard
  deps: AbortDeps
  closeOverlay: () => void
  gate: CompactGate
  stream: CompactStreamDeps
  write: (text: string) => void
  retry: (text: string) => void
  original?: ReplQueueItem
}

/** Report a failed turn. Never start a second host recovery for a retry. */
export async function handleTurnFailure(
  error: unknown,
  item: ReplQueueItem,
  ctx: FailureContext,
): Promise<void> {
  const message = errorText(error)
  ctx.write(formatTurnError(error))
  const overflow = parseContextLengthExceededError(message)
  if (overflow) ctx.closeOverlay()
  const failed = ctx.original ?? item
  const canRecover = overflow && ctx.guard.canRecover(ctx.deps, item, failed)
  if (canRecover) {
    const stream = createCompactStream(ctx.stream)
    const result = await ctx.gate
      .run(() =>
        tryRecoverContextExceeded(ctx.agent, message, {
          ...(stream ? { writeStream: stream.write, onSummaryAttempt: stream.onAttempt } : {}),
        }),
      )
      .finally(() => endQuietly(stream))
    for (const line of result.notices) {
      ctx.write(`  ${c.boldYellow("!")} ${c.yellow(contextNoticeText(line))}\n`)
    }
    if (result.shouldRetry && result.retryText) {
      ctx.retry(result.retryText)
      return
    }
  }
  ctx.agent.rollbackPendingTurn?.()
  if (!overflow && item.source !== "recovery") return
  if (failed.injectSource !== undefined || failed.schedule || failed.source === "inject") {
    const source = failed.schedule?.id || failed.injectSource || "plugin"
    const safe = source.slice(0, 128).replace(/[^a-zA-Z0-9_:./@-]/g, "?")
    const notice =
      source === "intercom"
        ? "Intercom wake failed. Read the mail with IntercomInbox."
        : `Injected prompt failed (${safe}).`
    ctx.write(`  ${c.boldYellow("!")} ${c.yellow(notice)}\n`)
    return
  }
  if (overflow && !canRecover) return // The guard already restored the waiting prompts.
  ctx.closeOverlay()
  if (failed.source === "recovery") {
    restoreFailedPrompt(ctx.deps.editor, {
      text: failed.retryDraft ?? failed.text,
      source: "user",
      commitLines: [],
    })
  } else restoreFailedPrompt(ctx.deps.editor, failed)
}
