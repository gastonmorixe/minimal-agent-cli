import type { RequestSnapshot } from "@minimal-agent/core/host/request-inspector"
import type { SidebandApi } from "@minimal-agent/core/host/sideband"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { dumpView } from "../logging/request-dump-model.ts"
import { renderDumpBlock } from "../ui/status/debug-dump.ts"

/** Display settings for a saved request. */
export interface InspectRenderOptions {
  readonly sideband?: SidebandApi
  readonly source?: string
  readonly color?: boolean
  readonly verbose?: boolean
  /** Terminal cells per line. Omit for unbounded output. */
  readonly width?: number
  /** Recorded request time in epoch milliseconds. */
  readonly ts?: number
}

/**
 * Render one request with the live debug frame, without a REPL or a subscription.
 *
 * @param snapshot - The redacted request.
 * @param options - Display settings and optional request time.
 * @returns A complete frame with a final newline.
 */
export function renderInspect(
  snapshot: RequestSnapshot,
  options: InspectRenderOptions = {},
): string {
  const { color, verbose = false, ts, width } = options
  const codec = options.sideband ? { sideband: options.sideband } : {}
  const dump = dumpView(snapshot, { lines: verbose, ...codec, ...(ts === undefined ? {} : { ts }) })
  const view = options.source
    ? { ...dump, fields: [["source", options.source] as const, ...dump.fields] }
    : dump
  // The live renderer clips compact rows but wraps verbose lines instead.
  const rows = verbose
    ? renderDumpBlock(view, undefined, {
        enabled: true,
        ...codec,
        ...(width !== undefined && width > 0 ? { wrapWidth: width } : {}),
      })
    : renderDumpBlock(view, width)
  const frame = `${rows.join("\n")}\n`
  return color ? frame : stripAnsi(frame)
}
