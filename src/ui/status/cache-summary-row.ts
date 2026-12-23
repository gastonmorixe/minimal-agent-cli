/**
 * Cache summary row: ONE scrollback line for the cache misses of a session
 * (todo 009), instead of one row for each break.
 *
 * The cache plugin sends {@link CACHE_DID_SUMMARY} at the milestones (1, 3,
 * 10, 30, ...). The row is loud (warning color, skin `◆`) only when the
 * summary is `loud` (a fixable miss with a real cost); every other summary is
 * a quiet dim row (`◇`). Full per-miss diagnostics stay in the log.
 *
 * @module ui/status/cache-summary-row
 */

import type { EventBus } from "@minimal-agent/core/host/event-bus"
import { CACHE_DID_SUMMARY, type CacheSummaryPayload } from "@minimal-agent/core/plugin-api"
import { displayWidth, truncateDisplayWidth } from "@minimal-agent/core/plugin-api/utils/term-width"
import { ANSI_CODES } from "../../terminal-kit/ansi.ts"
import { PALETTE } from "../../terminal-kit/palette.ts"
import { formatScrollbackTs } from "./scrollback.ts"

const paint = (open: string, s: string): string => `${open}${s}${ANSI_CODES.FG_RESET}`
const dim = (s: string): string => `${ANSI_CODES.DIM}${s}${ANSI_CODES.DIM_CLOSE}`
const bold = (open: string, s: string): string =>
  `${ANSI_CODES.BOLD}${open}${s}${ANSI_CODES.FG_RESET}${ANSI_CODES.BOLD_CLOSE}`

const CATEGORIES = new Set(["fixable", "expected", "external", "unknown"])

/**
 * Check an untrusted bus payload for a v1 {@link CacheSummaryPayload}.
 *
 * @returns The payload when valid, else `null`.
 */
export function parseCacheSummaryPayload(raw: unknown): CacheSummaryPayload | null {
  if (raw === null || typeof raw !== "object") return null
  const p = raw as Record<string, unknown>
  if (p.v !== 1) return null
  if (typeof p.misses !== "number" || typeof p.tokensLost !== "number") return null
  if (typeof p.costUSD !== "number" || typeof p.message !== "string") return null
  if (typeof p.loud !== "boolean") return null
  if (typeof p.topCategory !== "string" || !CATEGORIES.has(p.topCategory)) return null
  if (!Array.isArray(p.items)) return null
  if (p.at !== undefined && typeof p.at !== "number") return null
  return p as unknown as CacheSummaryPayload
}

/** Options of {@link formatCacheSummaryRow}. */
export interface CacheSummaryRowOptions {
  /** Fallback timestamp (epoch ms) when the payload has no `at`. Default `Date.now()`. */
  readonly now?: number
  /** Terminal width. The row is kept under it. Omitted: no truncation. */
  readonly columns?: number
  /**
   * The session id of this TUI. A summary of another session (for example an
   * in-process sub-agent) gets a `session <first 8>` part, as the break row.
   * Omitted: no label.
   */
  readonly ownSessionId?: string
}

/** Render one summary as one row (no trailing newline). Pure. */
export function formatCacheSummaryRow(
  p: CacheSummaryPayload,
  opts: CacheSummaryRowOptions = {},
): string {
  // Every cache row has the warning color (gold), as the scrollback sink.
  // The glyph and the body tell a loud summary from a quiet one.
  const color = PALETTE.gold
  const glyph = p.loud ? "◆" : "◇"
  const parts = [p.message]
  const sid = typeof p.sessionId === "string" ? p.sessionId : ""
  if (opts.ownSessionId && sid && sid !== opts.ownSessionId) {
    parts.push(`session ${sid.slice(0, 8)}`)
  }
  const head = `  ${paint(color, glyph)} ${bold(color, "cache")} `
  const tail = ` ${dim(`· ${formatScrollbackTs(p.at ?? opts.now ?? Date.now())}`)}`
  let body = parts.join(" · ")
  if (opts.columns !== undefined && opts.columns > 0) {
    const max = opts.columns - 1
    const room = max - displayWidth(head) - displayWidth(tail)
    if (room < 2) {
      return truncateDisplayWidth(`${head}${tail.trimStart()}`, Math.max(1, max), "…")
    }
    if (displayWidth(body) > room) body = truncateDisplayWidth(body, room, "…")
  }
  return `${head}${p.loud ? body : dim(body)}${tail}`
}

/** Options of {@link attachCacheSummaryRows}. */
export interface AttachCacheSummaryRowsOptions {
  /** Terminal width at the time of each row. */
  readonly columns?: () => number | undefined
  /** Clock for the fallback timestamp. */
  readonly now?: () => number
  /** The session id of this TUI. See {@link CacheSummaryRowOptions.ownSessionId}. */
  readonly ownSessionId?: string
}

/**
 * Subscribe to {@link CACHE_DID_SUMMARY} and write one row for each summary.
 * A malformed payload is ignored.
 *
 * @returns A function that unsubscribes. Idempotent.
 */
export function attachCacheSummaryRows(
  bus: Pick<EventBus, "on">,
  write: (text: string) => void,
  opts: AttachCacheSummaryRowsOptions = {},
): () => void {
  let off: (() => void) | null = bus.on(CACHE_DID_SUMMARY, (ctx) => {
    const p = parseCacheSummaryPayload(ctx.payload)
    if (p === null) return
    const now = opts.now?.()
    const columns = opts.columns?.()
    write(
      `${formatCacheSummaryRow(p, {
        ...(now !== undefined ? { now } : {}),
        ...(columns !== undefined ? { columns } : {}),
        ...(opts.ownSessionId ? { ownSessionId: opts.ownSessionId } : {}),
      })}\n`,
    )
  })
  return () => {
    off?.()
    off = null
  }
}
