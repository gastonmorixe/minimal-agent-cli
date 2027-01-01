/**
 * Host-owned `/compact` slash command.
 *
 * Not a plugin: the handler needs a live agent with `compact()` (legacy
 * {@link Agent} or {@link AgentCore}). Registered into the CommandRegistry
 * after the agent is constructed so slash-menu / `hasCommand` /
 * `dispatchCommand` all see it.
 *
 * Manual path blocks: `invoke` awaits `compact()` before it returns the
 * user message. No fire-forget.
 *
 * Arg parsing lives in {@link parseCompactArgs} (agent/context-compact):
 * this module only applies host defaults (`local`, `DEFAULT_KEEP_TAIL`).
 *
 * @module host/commands/compact
 */

import {
  type CompactRequestOpts,
  type CompactStats,
  DEFAULT_KEEP_TAIL,
  parseCompactArgs,
} from "@minimal-agent/core/host/compact-contract"
import {
  type CommandContext,
  type CommandNoticeBlock,
  type ResolvedCommand,
} from "@minimal-agent/core/plugin-api/types/plugin"
import { compactArgsErrorText, compactFailureText, errorText } from "../startup/core-text.ts"
import { summaryCutText } from "../startup/turn-notice-text.ts"

/** Minimal agent surface the host command needs. */
export interface CompactAgentLike {
  compact?(opts?: CompactRequestOpts): Promise<CompactStats>
}

/**
 * Build a {@link ResolvedCommand} for `/compact` bound to `agent`.
 *
 * `pluginId` is `"host"` so the menu/diagnostics can distinguish it from
 * plugin-contributed commands.
 */
export function createCompactHostCommand(agent: CompactAgentLike): ResolvedCommand {
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name: "compact",
      summary: "Compact model-facing context (remote provider API or local checkpoint)",
      argHint: '[mode] [tail=N] [focus="..."]',
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async (ctx: CommandContext) => {
      if (typeof agent.compact !== "function") {
        return {
          kind: "error",
          message: "/compact is unavailable on this agent (no compact method).",
        }
      }
      const parsed = parseCompactArgs(ctx.argv ?? "")
      if (parsed.error !== undefined) {
        return { kind: "error", message: compactArgsErrorText(parsed.error) }
      }
      const mode = parsed.mode ?? "local"
      const keepTail = parsed.keepTail ?? DEFAULT_KEEP_TAIL
      const focus = parsed.focus?.trim() ? parsed.focus : undefined
      // The "Compacting context" status row belongs to the REPL compact
      // gate (`repl-compact-gate.ts`), which adds the queued count.
      const hostCtx = ctx as CommandContext & {
        writeStream?: (chunk: string) => void
        onProgress?: (delta: { deltaTokens: number }) => void
        onSummaryAttempt?: (attempt: number) => void | Promise<void>
      }
      try {
        const stats = await agent.compact({
          reason: "manual",
          mode,
          keepTail,
          ...(focus ? { focus } : {}),
          // No `signal`: the core compact job ignores it, and the registry
          // command timer must not abort a compact. Only the user aborts it
          // (`AgentCore.abortCompact()`).
          ...(hostCtx.writeStream ? { writeStream: hostCtx.writeStream } : {}),
          ...(hostCtx.onProgress ? { onProgress: hostCtx.onProgress } : {}),
          ...(hostCtx.onSummaryAttempt ? { onSummaryAttempt: hostCtx.onSummaryAttempt } : {}),
        })
        return { kind: "notice", block: buildCompactNoticeBlock(stats, { mode, keepTail, focus }) }
      } catch (e) {
        return {
          kind: "error",
          message: `compact failed: ${errorText(e)}`,
        }
      }
    },
  }
}

/**
 * Why a compaction did not do what it was asked, or `undefined`. The cause of
 * a checkpoint with no summary comes first: then the older messages are gone.
 */
export function compactCauseText(stats: CompactStats): string | undefined {
  if (stats.kind !== "local") return undefined
  if (stats.summaryError) return `summary failed: ${compactFailureText(stats.summaryError)}`
  return stats.remoteError && `remote unavailable: ${compactFailureText(stats.remoteError)}`
}

/**
 * Build the framed `/compact` result block. Body is the full checkpoint
 * markdown (no line/width clamp), or what is lost and the full summary when
 * the summary does not have all messages. Host markdown rendering happens later.
 */
export function buildCompactNoticeBlock(
  stats: CompactStats,
  opts: { mode: string; keepTail: number; focus?: string },
): CommandNoticeBlock {
  const block: CommandNoticeBlock = {
    icon: "✓",
    title: `compact (${stats.kind}): ${stats.messagesBefore} → ${stats.messagesAfter} messages`,
  }
  const infoParts: string[] = []
  if (opts.mode !== "local" || opts.keepTail !== DEFAULT_KEEP_TAIL) {
    infoParts.push(`mode: ${opts.mode}, tail: ${opts.keepTail}`)
  }
  if (opts.focus) infoParts.push(`focus: ${opts.focus}`)
  if (infoParts.length > 0) block.info = infoParts.join(" · ")
  // The checkpoint tells the model about the loss, and the line below tells the
  // user. So with a loss, the block has the summary only: one line for the user.
  const text = stats.summaryCut ? stats.summaryText : (stats.checkpointText ?? stats.summaryText)
  const summary = text?.trim()
  if (summary && summary.length > 0) {
    block.body = summary.split("\n")
  } else if (opts.mode === "tail") {
    block.body = [`Retained last ${opts.keepTail} message(s) verbatim. Older history was dropped.`]
  } else if (opts.mode === "local") {
    block.body = [
      `Summary unavailable (stub checkpoint). ${stats.messagesAfter} messages kept verbatim.`,
    ]
  }
  // First, so that a long checkpoint does not hide it.
  if (stats.summaryCut) block.body = [summaryCutText(stats.summaryCut), "", ...(block.body ?? [])]
  // Make silent remote→local fallback visible in the TUI (plan-auth
  // wrong-host 401 used to look like a successful "local" compact).
  // The cause is facts (CompactFailure); the CLI owns the text.
  const cause = compactCauseText(stats)
  if (cause !== undefined) block.footer = cause
  return block
}

/**
 * Register `/compact` on the loader when present. No-op when `loader` is
 * null (plugins disabled). Returns whether registration succeeded.
 */
export function registerCompactHostCommand(
  loader: { registerHostCommand(cmd: ResolvedCommand): boolean } | null | undefined,
  agent: CompactAgentLike,
): boolean {
  if (!loader) return false
  return loader.registerHostCommand(createCompactHostCommand(agent))
}
