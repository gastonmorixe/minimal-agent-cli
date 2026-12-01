/**
 * The footer band of the live-area REPL: the producers that share the
 * editor's `setFooterLines` (the diagnostic surface, the plugin live-area
 * slots and the background jobs line). Moved out of `repl-live-area.ts` to
 * keep that file under its line budget. Behavior is the same.
 *
 * @module ui/status/footer-band
 */

import type { ResolvedLiveAreaSlot } from "@minimal-agent/core/plugin-api/types/plugin"

import type { TuiDiagnosticSurface } from "./diagnostic-surface.ts"
import type { LiveAreaScheduler, LiveAreaSchedulerDeps } from "./live-area-scheduler.ts"

/** The editor methods the footer band writes to. */
export interface FooterBandEditor {
  setFooterLines?(lines: string[]): void
  setDecorationLines?(lines: string[]): void
}

/** The loader slice the plugin slot scheduler reads. */
export interface FooterBandLoader {
  bus(): LiveAreaSchedulerDeps["bus"]
  agentContext(): LiveAreaSchedulerDeps["agent"]
  capabilityHostFor(id: string): ReturnType<NonNullable<LiveAreaSchedulerDeps["hostFor"]>>
}

/** What {@link attachFooterBand} returns. */
export interface FooterBand {
  /** The diagnostic surface (the last warn or error), or `null`. */
  surface: TuiDiagnosticSurface | null
  /** The plugin slot scheduler, or `null` with no slot. */
  scheduler: LiveAreaScheduler | null
  /** Set the background jobs line (`[]` clears it). No-op with no footer. */
  setJobsLines(lines: string[]): void
}

/**
 * Build the footer band. The producers merge through `FooterAggregator`, so
 * the editor gets one `[diagnostic..., jobs..., plugin...]` array on every
 * change. Diagnostic lines come first, so a stale warning never goes off
 * screen when a quota line paints.
 *
 * The plugin scheduler runs only with at least one slot. The diagnostic
 * surface always runs: a run with no plugin can still see auth refresh
 * storms. With no `setFooterLines` on the editor, nothing is attached.
 */
export async function attachFooterBand(
  editor: FooterBandEditor,
  loader: FooterBandLoader | null | undefined,
  slots: readonly ResolvedLiveAreaSlot[],
): Promise<FooterBand> {
  if (typeof editor.setFooterLines !== "function") {
    return { surface: null, scheduler: null, setJobsLines: () => {} }
  }
  const { FooterAggregator } = await import("./footer-aggregator.ts")
  const { TuiDiagnosticSurface } = await import("./diagnostic-surface.ts")
  const { getDiagnosticBus } = await import("@minimal-agent/core/host/diagnostics")

  const aggregator = new FooterAggregator(
    (lines) => editor.setFooterLines?.(lines),
    // Header slots fall back to the footer with a one-time notice; the
    // decoration passthrough stays for a slot that asks for it.
    (lines) => editor.setDecorationLines?.(lines),
  )
  const surface = new TuiDiagnosticSurface()
  surface.bindSink(aggregator.diagnosticSink())
  surface.attach(getDiagnosticBus())

  let scheduler: LiveAreaScheduler | null = null
  if (slots.length > 0) {
    const { LiveAreaScheduler } = await import("./live-area-scheduler.ts")
    scheduler = new LiveAreaScheduler(slots as ResolvedLiveAreaSlot[], aggregator.pluginSink(), {
      // The loader's event bus drives `refreshOn` slot events.
      bus: loader?.bus(),
      // The same frozen AgentContext the loader gives every plugin context.
      agent: loader?.agentContext(),
      // Per-plugin capability host: a slot's `ctx.host` has exactly the
      // namespaces that plugin declared (deny-by-default).
      ...(loader ? { hostFor: (id: string) => loader.capabilityHostFor(id) } : {}),
    })
    scheduler.start()
  }
  const jobs = aggregator.jobsSink()
  return { surface, scheduler, setJobsLines: (lines) => jobs(lines) }
}
