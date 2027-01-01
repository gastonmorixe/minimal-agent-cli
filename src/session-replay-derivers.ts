/**
 * Replay re-derivers : recover the `display` / `displayHeader` /
 * `displayFooter` fields the live transcript drew for a tool call, when
 * the session JSONL was written BEFORE those fields were persisted (or
 * by a tool that doesn't supply them).
 *
 * Two layers, plugin first:
 *
 *   1. **Loader-registered replay renderers (the seam).** A plugin may
 *      declare a `replayRenderers` entry in its manifest; the loader
 *      resolves the handler module through its blessed dynamic-import
 *      seam and registers it here via {@link registerReplayRenderer}.
 *      At replay time {@link deriveDisplayFallback} gives the
 *      registered renderer first crack at the row. The tasks plugin
 *      uses this to re-render historical `Task` calls with full ANSI
 *      styling from the per-session sidecar. A renderer that returns
 *      `undefined` (or throws) falls through to layer 2 — a buggy or
 *      absent plugin never breaks `--resume`.
 *
 *   2. **Core-local fallbacks.** Pure functions with no plugin
 *      dependency:
 *
 *      - **Task** — split `content` at the first / last lines and treat
 *        the middle as the body (the Task plugin's `content` is built
 *        by joining the same `displayParts`, so the split recovers the
 *        plain-text tree shape, minus ANSI styling).
 *      - **Edit** — the changed lines of `old_string` / `new_string`,
 *        for each match, with the line numbers of the record
 *        ({@link storedEditLines}). With no valid numbers: one time, with
 *        no line numbers. Colorized through the core-local
 *        {@link renderUnifiedDiff}, so the pink/lime styling matches the
 *        live tool.
 *      - **Write** — the whole input in the same Read-style capped preview
 *        the live view draws for a new file. The label says "new file" only
 *        when the record does ({@link storedWrite}).
 *
 * Each re-deriver is a pure function `(input, content) -> overrides?`.
 * The return shape mirrors `ToolResultRecord`'s presentation fields.
 * `undefined` means "no override produced, fall back to the default
 * content rendering" — never "throw".
 *
 * @module session-replay-derivers
 */

import { buildEditDiff, buildFileDiff } from "@minimal-agent/core/host/diff"
import {
  getReplayRenderer,
  type ReplaySidecarTask,
} from "@minimal-agent/core/host/session-replay-sidecar"
import { NO_SIDEBAND, type SidebandReader } from "@minimal-agent/core/host/sideband"
import {
  writeContentFromInput,
  writePathFromInput,
} from "@minimal-agent/core/host/tool-input-aliases"
import { viewPersistedOutcome } from "@minimal-agent/core/plugin-api"
import { storedEditLines, storedWrite } from "./stored-change.ts"
import { renderUnifiedDiff } from "./ui/render/unified-diff.ts"
import { c } from "./ui/style/ansi.ts"
import { diffSummary, newFileDisplay, newFileLines } from "./ui/tool-transcript/diff-rows.ts"

// The shared replay input shape and the renderer registry live in core, so
// the plugin loader and this host read one registry. The result shape is
// CLI-owned (spec S29): core does not read it.
export {
  clearReplayRenderers,
  type ReplaySidecarTask,
  type ReplayToolRenderer,
  type ReplayToolRenderInput,
  registerReplayRenderer,
} from "@minimal-agent/core/host/session-replay-sidecar"

/**
 * Override fields a re-deriver or a plugin replay renderer may fill. Each one
 * is optional: a deriver that only knows the body returns `{ display: "..." }`
 * and leaves the header and the footer untouched.
 */
export interface DerivedDisplay {
  display?: string
  displayHeader?: string
  displayFooter?: string
}

/**
 * The text of `content` before its trailing model-only annotations (the
 * truncation notice, the streak note, the preview hints, old and new). The
 * sideband codec finds the region, so the old forms of old session files
 * stay readable.
 */
function stripTrailingAnnotations(content: string, sb: SidebandReader): string {
  return content.slice(0, sb.trailing(content).bodyEnd)
}

/**
 * The Task plugin's `content` text is always `header\nbody\nfooter` (or
 * subsets when one of the parts is empty). Split it back into the three
 * presentation slots. Empty results return `undefined` so the caller
 * can fall through to the default rendering path.
 *
 * Heuristic: when content has ≥ 3 non-empty lines, line 0 is header,
 * line N-1 is footer, the rest is the body. With 2 lines we treat them
 * as header + body. With 1 line we surface it as the header. Zero
 * lines → no override.
 *
 * The body slot keeps any blank lines from the middle (the task plugin
 * uses a blank line between top-level tasks and the subtree). Trailing
 * whitespace on each line is preserved verbatim so the alignment the
 * user saw live stays intact.
 *
 * This is the CORE fallback: plain text only. The ANSI-colored
 * re-render (per-call status snapshots from the sidecar) lives in the
 * tasks plugin's `replayRenderers` handler and reaches replay through
 * {@link registerReplayRenderer}.
 */
export function deriveTaskDisplay(opts: {
  content: string
  /** Stored `outcome` (not validated here). A bad or missing value uses the codec cut. */
  outcome?: unknown
  /** Sideband reader for the cut with no valid `outcome`. Omitted: no cut. */
  sideband?: SidebandReader
}): DerivedDisplay | undefined {
  const view = viewPersistedOutcome(opts.content, opts.outcome)
  const trimmed = (
    view ? view.body : stripTrailingAnnotations(opts.content, opts.sideband ?? NO_SIDEBAND)
  ).replace(/\n+$/g, "")
  if (trimmed.length === 0) return undefined
  const lines = trimmed.split("\n")
  if (lines.length === 1) return { displayHeader: lines[0] }
  if (lines.length === 2) return { displayHeader: lines[0], display: lines[1] }
  const header = lines[0]
  const footer = lines[lines.length - 1]
  const bodyLines = lines.slice(1, -1)
  return { displayHeader: header, display: bodyLines.join("\n"), displayFooter: footer }
}

/** The stored `tool_result` fields that a deriver reads. */
interface StoredResult {
  content: string
  /** Stored `outcome`, not validated here. */
  outcome?: unknown
}

/**
 * Synthesize the changed lines of an `Edit` tool call from its persisted
 * input. We don't have the file's BEFORE content (the record holds no file
 * text, for privacy), so we use `old_string` itself as `before` and run the
 * same `buildEditDiff` the live tool uses, with no context lines. A match that
 * starts or ends inside a line shows only that part of the line.
 *
 * The record can hold the start line of each match. Each match then gets one
 * hunk with its line numbers. With no valid lines, the display has no `@@`
 * row, and the transcript then shows the change one time, with no numbers.
 *
 * Returns `undefined` when `old_string` / `new_string` are missing or
 * empty : we'd produce a contentless diff in that case and the live
 * tool wouldn't have either.
 */
export function deriveEditDisplay(
  input: Record<string, unknown>,
  stored?: StoredResult,
): DerivedDisplay | undefined {
  const filePath = typeof input.file_path === "string" ? input.file_path : null
  const oldString = typeof input.old_string === "string" ? input.old_string : null
  const newString = typeof input.new_string === "string" ? input.new_string : null
  if (filePath === null || oldString === null || newString === null) return undefined
  if (oldString.length === 0) return undefined
  // Fragments cannot tell us whether the file ends in a newline. Drop only
  // the standalone marker. Literal fragment lines have a `-` or `+` prefix.
  const rows = buildEditDiff(filePath, oldString, oldString, newString, false, 0)
    .split("\n")
    .filter((line) => line !== "\\ No newline at end of file")
  // One fragment gives one hunk: two file headers, the `@@` row, the lines.
  const header = /^@@ -(\d+),(\d+) \+\d+,(\d+) @@$/.exec(rows[2] ?? "")
  if (header === null) return undefined
  const [first, oldLen, newLen] = header.slice(1).map(Number) as [number, number, number]
  const change = rows.slice(3).join("\n")

  const lines = storedEditLines(
    stored?.content,
    stored?.outcome,
    oldString,
    input.replace_all === true,
  )
  if (lines === undefined) {
    const summary = diffSummary(rows.join("\n"), false)
    return { display: `${c.dim(summary)}\n${renderUnifiedDiff(change)}` }
  }
  // Each match before this one moved the new lines by the same number.
  const shift = newString.split("\n").length - oldString.split("\n").length
  const patch = lines
    .map((line, i) => {
      const start = line + first - 1
      return `@@ -${start},${oldLen} +${start + i * shift},${newLen} @@\n${change}`
    })
    .join("\n")
  return { display: `${c.dim(diffSummary(patch, false))}\n${renderUnifiedDiff(patch)}` }
}

/**
 * The preview of a `Write` tool call from its persisted input: the first
 * lines of the written content, as the live view draws them for a new file.
 *
 * The label says "new file" only when the record says so. For a file that had
 * text, it is neutral and has the line counts of the record (the live view
 * shows a diff there, but the record holds no file text, for privacy). With no
 * valid data the file was possibly not new, so the label is neutral too.
 */
export function deriveWriteDisplay(
  input: Record<string, unknown>,
  stored?: StoredResult,
): DerivedDisplay | undefined {
  const patch = writeNewFilePatch(input)
  if (patch === undefined) return undefined
  const total = newFileLines(patch).length
  const write = storedWrite(stored?.content, stored?.outcome, total)
  const facts =
    write?.newFile === false
      ? `+${write.added} −${write.removed}`
      : `${total} ${total === 1 ? "line" : "lines"}`
  const label = write?.newFile === true ? undefined : `file written · ${facts}`
  const { display, footer } = newFileDisplay(patch, null, label)
  return footer === undefined ? { display } : { display, displayFooter: footer }
}

/**
 * The all-additions patch a replayed `Write` renders from: the whole input
 * content as a new file. `undefined` when the input has no path or content.
 */
export function writeNewFilePatch(input: Record<string, unknown>): string | undefined {
  const pathArg = writePathFromInput(input)
  const contentArg = writeContentFromInput(input)
  if (pathArg.status !== "ok" || contentArg.status !== "ok") return undefined
  if (contentArg.value.length === 0) return undefined
  const patch = buildFileDiff(pathArg.value, "", contentArg.value, 0)
  return patch === "" ? undefined : patch
}

/**
 * Validate and narrow a renderer's return value. Plugins are untrusted
 * here: anything that isn't a plain object with string presentation
 * fields is treated as "declined" so the core fallback still runs.
 */
function sanitizeRendererResult(result: unknown): DerivedDisplay | undefined {
  if (typeof result !== "object" || result === null) return undefined
  const r = result as Record<string, unknown>
  const out: DerivedDisplay = {}
  if (typeof r.display === "string") out.display = r.display
  if (typeof r.displayHeader === "string") out.displayHeader = r.displayHeader
  if (typeof r.displayFooter === "string") out.displayFooter = r.displayFooter
  if (
    out.display === undefined &&
    out.displayHeader === undefined &&
    out.displayFooter === undefined
  ) {
    return undefined
  }
  return out
}

/**
 * Tool-name → re-deriver dispatch. Used by `toolDisplaysFromRecords`
 * in `src/session-replay.ts` when the persisted `tool_result` row has
 * no `display` / `displayHeader` / `displayFooter` of its own.
 *
 * Resolution order per row:
 *
 *   1. A loader-registered plugin renderer for the tool name (the
 *      seam). Errors and `undefined` fall through.
 *   2. The core-local fallback for Task / Edit / Write.
 *   3. `undefined` — the row renders its model-facing `content`.
 *
 * Errors inside any layer are swallowed (returns undefined) so a buggy
 * renderer never breaks the resume path : the worst case is "this tool
 * row falls back to the unconditional content render".
 */
export function deriveDisplayFallback(opts: {
  toolName: string
  input: Record<string, unknown> | undefined
  content: string
  /** Stored `outcome` of the `tool_result` record (not validated here). */
  outcome?: unknown
  isError: boolean
  /**
   * Wall-clock at the moment the historical call ran. Forwarded to
   * registered plugin renderers (the tasks plugin uses it for
   * cutoff-based status reconstruction). Core fallbacks ignore it.
   */
  callTs?: Date | null
  /**
   * Sidecar task list (already parsed). Forwarded to registered plugin
   * renderers for ANSI-colored re-rendering. When omitted / empty, the
   * core Task fallback's content-split path still works (plain text).
   */
  sidecarTasks?: readonly ReplaySidecarTask[] | null
  /** Sideband reader for the Task fallback cut. Omitted: no cut. */
  sideband?: SidebandReader
}): DerivedDisplay | undefined {
  if (opts.isError) return undefined
  const input = opts.input ?? {}

  // Layer 1: plugin-registered renderer (the loader-resolved seam).
  const renderer = getReplayRenderer(opts.toolName)
  if (renderer !== undefined) {
    try {
      const result = sanitizeRendererResult(
        renderer({
          input,
          content: opts.content,
          callTs: opts.callTs ?? null,
          sidecarTasks: opts.sidecarTasks ?? null,
        }),
      )
      if (result !== undefined) return result
    } catch {
      // Fall through to the core fallback below.
    }
  }

  // Layer 2: core-local fallbacks.
  try {
    switch (opts.toolName) {
      case "Task":
        return deriveTaskDisplay({
          content: opts.content,
          outcome: opts.outcome,
          ...(opts.sideband === undefined ? {} : { sideband: opts.sideband }),
        })
      case "Edit":
        return deriveEditDisplay(input, opts)
      case "Write":
        return deriveWriteDisplay(input, opts)
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}
