/**
 * Render a failed turn as the red `error <message>` line, plus the provider
 * hint (see `llm/error-hint.ts`) on its own dim line under it.
 *
 * Shared by the live-area REPL, the plain REPL, and the non-interactive path,
 * so every surface shows the hint the same way.
 *
 * @module host/ui/turn-error
 */

import { errorCode, errorHint } from "@minimal-agent/core/host/error-hint"

import { errorText } from "../startup/core-text.ts"
import { c } from "./style/ansi.ts"

export { errorCode, errorHint }

/** Indent that aligns the hint under the message (after `  error `). */
const HINT_INDENT = "        "

/**
 * Delta proxy 0.2.3 and older forwards only `Authorization`. A provider that
 * needs another header then replies 400 or 401, and its text does not name the
 * proxy. The same reply can come from a bad credential, so the text says
 * "possibly".
 */
const OLD_PROXY_HINT =
  "The delta proxy is possibly 0.2.3 or older and does not forward a header that this " +
  "provider needs. Upgrade the proxy, or check the credential."

let nativeProxyActive = false

/** Set at provider boot: the run sends a native provider through the delta proxy. */
export function setNativeProxyActive(active: boolean): void {
  nativeProxyActive = active
}

/**
 * The hint of the error, else {@link OLD_PROXY_HINT} for a 400 or 401 that the
 * delta proxy relayed (only the proxy writes `upstream_status`). A full
 * context (`recovery: "compact"`) is a 400 with a known cause.
 */
function hintOf(err: unknown): string | undefined {
  const own = errorHint(err)
  if (own !== undefined || !nativeProxyActive) return own
  if ((err as { recovery?: unknown } | null | undefined)?.recovery === "compact") return undefined
  return /"upstream_status":40[01]\b/.test(errorText(err)) ? OLD_PROXY_HINT : undefined
}

/** The dim hint line for `err` (with trailing newline), or `""` when none. */
export function formatErrorHintLine(err: unknown): string {
  const hint = hintOf(err)
  return hint ? `${HINT_INDENT}${c.dim(hint)}\n` : ""
}

/** `\n  error <message>\n` plus the dim hint line when the error has one. */
export function formatTurnError(err: unknown): string {
  const msg = errorText(err)
  return `\n  ${c.boldRed("error")} ${msg}\n${formatErrorHintLine(err)}`
}

/**
 * The process-level `fatal: <message>` text (non-interactive runs), plus the
 * dim hint line when the error has one. No trailing newline.
 */
export function formatFatalError(err: unknown): string {
  const msg = errorText(err)
  const hint = hintOf(err)
  return hint ? `fatal: ${msg}\n  ${c.dim(hint)}` : `fatal: ${msg}`
}
