import {
  primeProviderSessionInfo,
  resolveProviderSessionInfo,
} from "@minimal-agent/core/host/provider-session"
import { formatQuotaWindows } from "../ui/chrome/quota-summary.ts"
import { startStartupRowSpinner } from "../ui/startup/tree.ts"
import { c } from "../ui/style/ansi.ts"
import { authKindOfAuthResult, type StartupProviderState } from "./provider-boot.ts"

/** Read the same account for the startup probe and the banner. */
export async function printQuotaBanner(
  state: StartupProviderState,
  showOverage: boolean,
): Promise<void> {
  const spinner = startStartupRowSpinner("quota", c.dim("checking..."))
  const ctx = {
    providerId: state.selectedProviderId,
    credentialName: state.credentialName,
    authKind: authKindOfAuthResult(state.auth),
  }
  await primeProviderSessionInfo(state.selectedModel, ctx)
  let segment = ""
  try {
    const info = await resolveProviderSessionInfo(state.selectedModel, ctx)
    segment = formatQuotaWindows(info.quota?.windows ?? [], {
      leadSpaces: 2,
      showOverage,
      overage: info.quota?.overage,
      styles: c,
    })
  } catch {
    // A missing quota must not stop startup.
  }
  spinner.ok(`${c.boldGreen("ok")} ${c.boldGreen("✔")}${segment}`)
}
