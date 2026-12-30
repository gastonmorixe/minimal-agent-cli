/** Choose the footer owner once, when the host starts the live REPL. */
import { loadTerminalConfig, type TerminalConfig } from "../../config/terminal-config.ts"
import type { FooterSlot } from "../../plugins-ui/resolve-slot.ts"
import type { FooterLayout } from "./footer-layout.ts"

/** Only the old quota footer already includes the session identity in its text. */
function ownsLegacyIdentity(slot: FooterSlot): boolean {
  return (
    slot.pluginId === "quota-status" &&
    slot.definition.id === "quota" &&
    slot.definition.position !== "header" &&
    typeof slot.invokeFooterParts !== "function"
  )
}

/** Read preferences once at startup. Sessions without an id keep the old path. */
export function loadFooterLayout(sessionId: string | undefined, slots: readonly FooterSlot[]) {
  if (!sessionId) return undefined
  return resolveFooterLayout(sessionId, slots, loadTerminalConfig().statusBar, process.env)
}

/** Use the host session, not an inherited session id or a slot result. */
export function resolveFooterLayout(
  sessionId: string | undefined,
  slots: readonly FooterSlot[],
  statusBar: TerminalConfig["statusBar"],
  env: Readonly<Record<string, string | undefined>>,
): FooterLayout | undefined {
  const sid = sessionId?.trim().slice(0, 8)
  if (!sid || statusBar?.script || env.MINIMAL_AGENT_QUOTA_OVERFLOW === "wrap") return undefined
  if (slots.some(ownsLegacyIdentity)) return undefined

  const name = env.MINIMAL_AGENT_AGENT_NAME?.trim()
  return {
    identity: name ? { sid, name } : { sid },
    ...(statusBar?.segments ? { segments: statusBar.segments } : {}),
  }
}
