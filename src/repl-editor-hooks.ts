/**
 * Host-side editor channel wiring used by the live-area REPL.
 *
 * Extracted from `repl-live-area.ts` so that file stays under the
 * max-lines budget. Registers the plugin → editor bridge channels:
 * buffer set, footer overlay, buffer styles, and modal overlay
 * open/close.
 */

import { getSessionId } from "@minimal-agent/core/host/session-id"
import {
  type HookContextEntry,
  isHookContextEntry,
  type TurnWillStartPayload,
} from "@minimal-agent/core/sdk/lifecycle"
import { readPickerView } from "./editor/picker-payload.ts"
import { FOOTER_LAYER_OVERLAY, FOOTER_PRIORITY_OVERLAY } from "./editor-controller.ts"
import { Picker } from "./ui/picker.ts"
import type { PickerView } from "./ui/picker-view.ts"

/** Minimal editor surface the hooks touch. */
export interface EditorHooksEditor {
  setBuffer?: (text: string) => void
  setPickerView?: (view: PickerView | null) => void
  isOverlayOwned?: () => boolean
  setCompletionSuppressed?: (suppressed: boolean) => void
  setFooterLines?: (lines: string[]) => void
  setFooterLayer?: (id: string, lines: string[], opts?: { priority?: number }) => void
  clearFooterLayer?: (id: string) => void
  setBufferStyles?: (spans: Array<{ start: number; end: number; style: string }>) => void
  setBufferStyleLayer?: (
    source: string,
    spans: Array<{ start: number; end: number; style: string }>,
  ) => void
  openOverlay?: (owner: string) => void
  closeOverlay?: (owner: string) => void
  isOverlayOwner?: (owner: string) => boolean
  setPrompt?: (prompt: string, continuationPrompt?: string) => void
  /** The editor buffer: `displayText` shows a raw text with chip labels. */
  buffer?: () => { displayText(text: string): string }
}

/**
 * Minimal loader surface (hooks facade). Kept deliberately loose so the
 * real PluginLoader.hooks() facade is assignable without coupling this
 * helper to ListenOpts / CallerKind. Parameter types stay as `any` so the
 * concrete hooks facade (stricter opts + typed payload generics) remains
 * assignable under TypeScript's function parameter checking.
 */
export interface EditorHooksLoader {
  hooks(): {
    on: (channel: string, listener: (...args: any[]) => unknown, opts: any) => unknown
    emitChain: <T>(
      channel: string,
      payload: T,
      opts?: { signal?: AbortSignal },
    ) => Promise<{
      payload: T
      halted?: boolean
      additionalContext?: HookContextEntry[]
    }>
  }
}

/**
 * Register host listeners that bridge plugin bus channels onto the editor
 * controller. No-op when `loader` is nullish.
 */
export function registerEditorPluginHooks(
  loader: EditorHooksLoader | null | undefined,
  editor: EditorHooksEditor,
  basePrompt: (() => { prompt: string; continuationPrompt?: string }) | null = null,
  onPromptOverride:
    | ((prompt: { prompt: string; continuationPrompt?: string } | null) => void)
    | null = null,
): void {
  if (!loader) return
  let promptOwner: string | null = null
  let overlayOwner: string | null = null
  let picker: { kind: "modal" | "completion"; owner: string } | null = null
  let footer: { source?: string; lines: string[] } | null = null
  const displayText = (text: string) => editor.buffer?.().displayText(text) ?? text

  // Old sinks share one overlay layer. New sinks keep that layer under the picker.
  function paintLines(lines: string[]): void {
    if (!lines.length && editor.clearFooterLayer) editor.clearFooterLayer(FOOTER_LAYER_OVERLAY)
    else if (editor.setFooterLayer) {
      editor.setFooterLayer(FOOTER_LAYER_OVERLAY, lines, { priority: FOOTER_PRIORITY_OVERLAY })
    } else editor.setFooterLines?.(lines)
  }

  function clearPicker(): void {
    if (!picker) return
    picker = null
    if (editor.setPickerView) editor.setPickerView(null)
    else paintLines(footer?.lines ?? [])
  }

  function dropFooter(): void {
    if (!footer) return
    footer = null
    if (!picker || editor.setPickerView) paintLines([])
  }

  loader.hooks().on(
    "editor.buffer.set",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const p = payload as { text?: unknown }
      if (typeof p.text !== "string") return
      if (typeof editor.setBuffer === "function") editor.setBuffer(p.text)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.buffer.set" },
  )

  // Keep writes synchronous. A deferred footer update could repaint a retired menu.
  let suppressCompletions = false
  loader.hooks().on(
    "editor.footer.set",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const { lines, source, completion } = payload as Record<string, unknown>
      if (!Array.isArray(lines) || !lines.every((line) => typeof line === "string")) return
      if (source !== undefined && (typeof source !== "string" || !source.trim())) return
      if (picker?.kind === "modal") return
      if (completion !== undefined) {
        if (!source || !lines.length || suppressCompletions) return
        if (editor.isOverlayOwned?.() ?? overlayOwner !== null) return
        const view = readPickerView(completion, "completion", displayText)
        if (!view) return
        picker = { kind: "completion", owner: source }
        if (footer?.source === source) dropFooter()
        if (editor.setPickerView) editor.setPickerView(view)
        else paintLines(lines)
        return
      }
      if (!lines.length) {
        if (footer?.source === source) dropFooter()
        if (picker?.owner === source) clearPicker()
        return
      }
      if (picker?.owner === source) clearPicker()
      footer = { source, lines: [...lines] }
      if (!picker || editor.setPickerView) paintLines(footer.lines)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.footer.set" },
  )

  // Plugins (e.g. intercom at-mentions, slash-menu tokens) paint SGR spans
  // over the live input. Payload `{spans, source?}` with code-point offsets.
  // `source` scopes the spans to one producer so concurrent plugins compose
  // instead of last-writer-wins; omit it to use the default layer. Empty
  // spans clear that source only. Validated before hand-off so a malformed
  // emit can't poison the renderer.
  loader.hooks().on(
    "editor.buffer.styles",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const p = payload as { spans?: unknown; source?: unknown }
      if (!Array.isArray(p.spans)) return
      const spans: Array<{ start: number; end: number; style: string }> = []
      for (const raw of p.spans) {
        if (!raw || typeof raw !== "object") return
        const s = raw as { start?: unknown; end?: unknown; style?: unknown }
        if (typeof s.start !== "number" || typeof s.end !== "number") return
        if (typeof s.style !== "string") return
        if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) return
        spans.push({ start: s.start, end: s.end, style: s.style })
      }
      const source = typeof p.source === "string" && p.source.length > 0 ? p.source : undefined
      if (source !== undefined && typeof editor.setBufferStyleLayer === "function") {
        editor.setBufferStyleLayer(source, spans)
        return
      }
      if (typeof editor.setBufferStyles === "function") editor.setBufferStyles(spans)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.buffer.styles" },
  )

  loader.hooks().on(
    "editor.prompt.set",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const p = payload as Record<string, unknown>
      if (
        typeof p.owner !== "string" ||
        typeof p.prompt !== "string" ||
        (p.continuationPrompt !== undefined && typeof p.continuationPrompt !== "string") ||
        (p.suppressCompletions !== undefined && typeof p.suppressCompletions !== "boolean") ||
        !editor.isOverlayOwner?.(p.owner)
      ) {
        return
      }
      promptOwner = p.owner
      suppressCompletions = p.suppressCompletions === true
      if (suppressCompletions && picker?.kind === "completion") clearPicker()
      editor.setCompletionSuppressed?.(suppressCompletions)
      const prompt = {
        prompt: p.prompt,
        ...(p.continuationPrompt === undefined ? {} : { continuationPrompt: p.continuationPrompt }),
      }
      onPromptOverride?.(prompt)
      editor.setPrompt?.(prompt.prompt, prompt.continuationPrompt)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.prompt.set" },
  )
  loader.hooks().on(
    "editor.prompt.clear",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const owner = (payload as { owner?: unknown }).owner
      if (typeof owner !== "string" || owner !== promptOwner) return
      promptOwner = null
      suppressCompletions = false
      editor.setCompletionSuppressed?.(false)
      onPromptOverride?.(null)
      const base = basePrompt?.()
      if (base) editor.setPrompt?.(base.prompt, base.continuationPrompt)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.prompt.clear" },
  )

  loader.hooks().on(
    "editor.picker.set",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const { owner } = payload as { owner?: unknown }
      if (typeof owner !== "string" || !owner || !editor.isOverlayOwner?.(owner)) return
      const view = readPickerView(payload, "modal", displayText)
      if (!view) return
      dropFooter()
      picker = { kind: "modal", owner }
      if (editor.setPickerView) {
        editor.setPickerView(view)
        return
      }
      const legacy = new Picker({
        items: view.rows.map(({ id, ...row }) => ({ value: id, ...row })),
        initial: view.selected,
        title: view.title,
        footer: view.footer,
      })
      paintLines(legacy.render(process.stdout.columns ?? 80))
    },
    { caller: "agent", priority: 5000, label: "agent:editor.picker.set" },
  )
  loader.hooks().on(
    "editor.picker.clear",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const owner = (payload as { owner?: unknown }).owner
      if (picker?.kind === "modal" && owner === picker.owner) clearPicker()
    },
    { caller: "agent", priority: 5000, label: "agent:editor.picker.clear" },
  )

  // Interactive command TUIs (/config, /usage) take MODAL ownership of the
  // input line. Payload `{owner}` is the opening plugin's id.
  loader.hooks().on(
    "editor.overlay.open",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const owner = (payload as { owner?: unknown }).owner
      if (typeof owner !== "string" || owner.length === 0) return
      if (overlayOwner !== owner) {
        dropFooter()
        if (picker?.kind === "completion" || picker?.owner !== owner) clearPicker()
      }
      overlayOwner = owner
      editor.openOverlay?.(owner)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.overlay.open" },
  )
  loader.hooks().on(
    "editor.overlay.close",
    (payload: unknown) => {
      if (!payload || typeof payload !== "object") return
      const owner = (payload as { owner?: unknown }).owner
      if (typeof owner !== "string" || owner.length === 0) return
      if (picker?.kind === "modal" && picker.owner === owner) clearPicker()
      if (overlayOwner === owner) overlayOwner = null
      editor.closeOverlay?.(owner)
    },
    { caller: "agent", priority: 5000, label: "agent:editor.overlay.close" },
  )
}

/** Optional session facts for the `turn.willStart` payload. */
export interface TurnWillStartFacts {
  /** Session id. Defaults to the process session id (`getSessionId()`). */
  readonly sid?: string
  /** Active agent mode id. Absent or null: no `agentMode` on the payload. */
  readonly agentMode?: string | null
  /**
   * The raw plugin source of a `prompt.inject` turn (for example
   * `memory-summary`), with no prefix. The cli is the only emitter that fills
   * `TurnWillStartPayload.source`. Absent or empty: no `source` on the payload.
   */
  readonly source?: string | undefined
}

/** What {@link applyTurnWillStart} returns. */
export interface TurnWillStartOutcome {
  text: string
  halted: boolean
  /**
   * Hook context entries for the core run (`opts.additionalContext`), as the
   * listeners gave them (strings, or `{ text, position }`). Always an array.
   */
  additionalContext: HookContextEntry[]
}

/** The well-formed entries of a chain result's `additionalContext`, unchanged, or `[]`. */
function contextOf(result: unknown): HookContextEntry[] {
  if (!result || typeof result !== "object") return []
  const ctx = (result as { additionalContext?: unknown }).additionalContext
  return Array.isArray(ctx) ? ctx.filter(isHookContextEntry) : []
}

/**
 * Run the `turn.willStart` chain so plugins can rewrite model-facing text
 * (e.g. expand at-mentions to peer XML) without changing scrollback.
 * The payload carries `text`, `sid`, and `agentMode` (when a mode is active).
 *
 * Returns the (possibly rewritten) text, whether a listener halted, and the
 * listeners' `additionalContext` (pass it to the core run).
 * Never throws: chain failures log to stderr and pass the original text.
 */
export async function applyTurnWillStart(
  loader: EditorHooksLoader | null | undefined,
  text: string,
  facts: TurnWillStartFacts = {},
  signal?: AbortSignal,
): Promise<TurnWillStartOutcome> {
  if (!loader) return { text, halted: false, additionalContext: [] }
  try {
    const payload: TurnWillStartPayload = {
      text,
      sid: facts.sid ?? getSessionId(),
      ...(facts.agentMode ? { agentMode: facts.agentMode } : {}),
      ...(facts.source ? { source: facts.source } : {}),
    }
    const result = await loader
      .hooks()
      .emitChain<TurnWillStartPayload>("turn.willStart", payload, signal ? { signal } : undefined)
    let next = text
    if (
      result &&
      typeof result.payload === "object" &&
      result.payload !== null &&
      typeof (result.payload as { text?: unknown }).text === "string"
    ) {
      next = (result.payload as { text: string }).text
    }
    return { text: next, halted: result?.halted === true, additionalContext: contextOf(result) }
  } catch (e) {
    process.stderr.write(
      `[repl] turn.willStart chain failed: ${e instanceof Error ? e.message : String(e)}\n`,
    )
    return { text, halted: false, additionalContext: [] }
  }
}
