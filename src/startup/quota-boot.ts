/**
 * The startup quota row: a cheap probe of the account quota before the
 * conversation starts. Moved out of `main.ts` to keep that file under its line
 * budget. No behavior change.
 *
 * @module startup/quota-boot
 */

import {
  primeProviderSessionInfo,
  resolveProviderSessionInfo,
} from "@minimal-agent/core/host/provider-session"
import { formatQuotaWindows } from "../ui/chrome/quota-summary.ts"
import { startStartupRowSpinner } from "../ui/startup/tree.ts"
import { c } from "../ui/style/ansi.ts"
import { providerWantsQuotaProbe } from "./provider-presentation.ts"

/** What {@link runStartupQuotaRow} reads. */
export interface StartupQuotaInput {
  /** The command plan says the command wants the quota row. */
  readonly needsQuota: boolean
  /** The ids of the live-area slots that plugins contribute. */
  readonly slotIds: readonly string[]
  readonly selectedModel: string
  readonly selectedProviderId: string
  readonly args: readonly string[]
  readonly env: NodeJS.ProcessEnv
  /** `skipQuota` of the user config. */
  readonly skipQuota: boolean | undefined
}

/**
 * Verify that the account has quota before the conversation starts.
 *
 * Skipped automatically when ANY loaded plugin contributes a live-area slot
 * with id `"quota"`: the slot fetches the same data asynchronously after the
 * REPL boots, so blocking the boot here would duplicate the work and bring
 * back the latency. The live area then shows up at once and the quota row
 * fills a moment later.
 */
export async function runStartupQuotaRow(input: StartupQuotaInput): Promise<void> {
  const { selectedModel, selectedProviderId, args, env } = input
  const hasQuotaSlot = input.slotIds.includes("quota")
  const shouldSkipQuota =
    !input.needsQuota ||
    // Only meaningful for a provider that declares a quota-probe seam. A
    // provider whose quota fills from chat traffic (or that has no quota
    // concept) declares none and skips the blocking boot probe. See
    // `providerWantsQuotaProbe` in src/startup/provider-presentation.ts.
    !providerWantsQuotaProbe(selectedProviderId) ||
    args.includes("--skip-quota") ||
    env.MINIMAL_AGENT_SKIP_QUOTA === "1" ||
    input.skipQuota === true ||
    hasQuotaSlot
  if (shouldSkipQuota) return

  const quotaSpinner = startStartupRowSpinner("quota", c.dim("checking..."))
  // Warm the selected provider's quota cache via its own session-prime seam
  // (the canonical, provider-neutral probe). Blocking-but-bounded: the prime
  // never throws and self-bounds its deadline, so a slow/unreachable provider
  // degrades to an empty banner segment rather than stalling boot. The old
  // path issued a provider-specific quota POST here and hard-exited on a bad
  // token; that boot-time, single-provider gate is intentionally gone: auth
  // failures now surface on the first real turn with a proper error.
  await primeProviderSessionInfo(selectedModel, { providerId: selectedProviderId })
  // Banner quota summary: provider-NEUTRAL path. The prime above populated the
  // quota cache; the provider plugin's session-info seam parses its own header
  // shapes into neutral QuotaWindows, and core renders those (header-name
  // knowledge stays out of core).
  let quotaSegment = ""
  try {
    const info = await resolveProviderSessionInfo(selectedModel, {
      providerId: selectedProviderId,
    })
    quotaSegment = formatQuotaWindows(info.quota?.windows ?? [], {
      leadSpaces: 2,
      showOverage: env.MINIMAL_AGENT_QUOTA_OVERAGE === "1",
      overage: info.quota?.overage,
      // Core emits plain text (S41). The CLI terminal-kit styles it.
      styles: c,
    })
  } catch {
    // No provider session seam (or cold cache): skip the segment.
  }
  quotaSpinner.ok(`${c.boldGreen("ok")} ${c.boldGreen("✔")}${quotaSegment}`)
}
