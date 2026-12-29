import type { RequestSnapshot } from "@minimal-agent/core/host/request-inspector"
import {
  foldRecordsForModel,
  type LoadedSession,
  lastTargetSwitch,
  loadSession,
  markRestoredSidebandBlocks,
} from "@minimal-agent/core/host/session-restore"
import {
  loadSidebandOnly,
  type SidebandApi,
  type SidebandOnlyOptions,
} from "@minimal-agent/core/host/sideband"
import { defaultSessionsDir } from "@minimal-agent/core/host-kit/session-store"
import { writeStdoutSafely } from "../infra/safe-stdout.ts"
import type { InspectArgs } from "../startup/inspect-args.ts"
import { resolveSavedTarget } from "./dump.ts"
import { readInspectCapture } from "./inspect-capture.ts"
import { renderInspect } from "./inspect-render.ts"

/** Fold the prefix, not the final history minus one message. A later compact,
 * rewind, tool result or model switch must not change the last request. */
function inspectContext(session: LoadedSession, next: boolean, sideband: SidebandApi) {
  const { records, meta } = session
  const end = records.findLastIndex((record) => record.kind === "assistant")
  if (!next && end < 0) throw new Error("no recorded assistant response to inspect")
  const prefix = next ? records : records.slice(0, end)
  const target = lastTargetSwitch(prefix)
  const messages = next ? session.messages : foldRecordsForModel(prefix)
  if (!next) markRestoredSidebandBlocks(messages, sideband)
  if (!messages.length) throw new Error("no saved request context to inspect")
  return {
    model: target?.model ?? meta?.model,
    providerId: target ? target.providerId : meta?.provider,
    messages,
    end,
  }
}

/** Only use the matching round. For a preview, reuse the last known prompt
 * and tools unless a later target switch invalidated them. */
function captureForRound(
  session: LoadedSession,
  sid: string,
  dir: string,
  end: number,
  model: string | undefined,
  next: boolean,
) {
  const response = session.records[end]
  if (response?.kind !== "assistant") return undefined
  if (next && session.records.slice(end + 1).some((r) => r.kind === "target_switch"))
    return undefined
  const prior = session.records
    .slice(0, end)
    .findLast(
      (r) =>
        r.kind === "user" ||
        r.kind === "assistant" ||
        r.kind === "tool_result" ||
        r.kind === "target_switch",
    )
  if (!prior || !("ts" in prior)) return undefined
  return readInspectCapture(sid, dir, Date.parse(prior.ts), Date.parse(response.ts), model)
}

/** Render a saved request or the context of a resumed session, then return. */
export async function runInspect(
  args: InspectArgs,
  cwd: string,
  roots: SidebandOnlyOptions["roots"],
): Promise<void> {
  const dir = defaultSessionsDir()
  const sid = resolveSavedTarget(args.target, cwd, dir, "inspect")
  const sideband = await loadSidebandOnly(roots ? { roots } : {})
  const session = loadSession(sid, dir, { sideband })
  const { model, providerId, messages, end } = inspectContext(session, args.next, sideband)
  const capture = captureForRound(session, sid, dir, end, model, args.next)
  const system = capture?.system ?? []
  const snapshot: RequestSnapshot = {
    model,
    ...(providerId ? { providerId } : {}),
    requestType: "conversation",
    stream: true,
    tools: capture?.tools ?? [],
    system,
    messages,
    cache: {
      system: system.flatMap((block, i) => (block.cache_control ? [i] : [])),
      messages: messages.flatMap(({ content }, i) => {
        const last = typeof content === "string" ? undefined : content.at(-1)
        return last && "cache_control" in last && last.cache_control ? [i] : []
      }),
    },
  }
  const mode = args.next ? "next context" : "last request"
  const source = capture ? `${mode} (history + recorded prompt/tools)` : `${mode} (history only)`
  const width = process.stdout.columns
  await writeStdoutSafely(
    renderInspect(snapshot, {
      source,
      sideband,
      verbose: args.verbose,
      color: args.color,
      ...(width ? { width } : {}),
      ...(capture && !args.next ? { ts: capture.ts } : {}),
    }),
  )
}
