/**
 * Build the live-area status controller of the REPL, with the live tool tree
 * when the agent has a tool call tracker. Kept out of `repl-live-area.ts` to
 * keep that file under its line budget.
 *
 * @module ui/status/live-area-status-factory
 */

import type { StatusBus } from "@minimal-agent/core/host/status-bus"
import { TOOL_PRESENTATION } from "../../plugins-ui/tool-presentation.ts"
import type { FrameClock } from "../frame-clock.ts"
import type { Spinner } from "../spinner/index.ts"
import type { StatusSpinnerTheme } from "./line-renderer.ts"
import { LiveAreaStatusController } from "./live-area-controller.ts"
import type { ToolCallTracker } from "./tool-calls.ts"

/** The editor methods the status controller needs. */
export interface StatusEditor {
  setStatus?(text: string | readonly string[] | null): void
  beginFrame?(): void
  endFrame?(): void
  /** One live-area paint for all the changes in `fn`. */
  batch?(fn: () => void): void
}

/**
 * The status controller. With a `tracker`, the open tool calls show as rows
 * of the status slot, and a call row goes away in the same frame as the
 * block of that call. `frameClock` is the shared clock of the live area:
 * the controller and the slot scheduler paint on its frames. Throws when the
 * editor has no `setStatus`.
 */
export function createLiveAreaStatus(opts: {
  bus: StatusBus
  editor: StatusEditor
  spinner: Spinner<StatusSpinnerTheme> | undefined
  tracker: ToolCallTracker | null
  frameClock?: FrameClock
}): LiveAreaStatusController {
  const { bus, editor, spinner, tracker, frameClock } = opts
  if (typeof editor.setStatus !== "function") {
    throw new Error("runRepl: editor.setStatus is required when statusRenderer is omitted")
  }
  if (tracker) {
    tracker.setFrameHooks({
      begin: () => editor.beginFrame?.(),
      end: () => editor.endFrame?.(),
    })
  }
  return new LiveAreaStatusController(
    bus,
    { setStatus: (text) => editor.setStatus?.(text) },
    {
      spinner,
      ...(frameClock ? { frameClock } : {}),
      ...(tracker ? { toolTree: { tracker, presentation: TOOL_PRESENTATION } } : {}),
    },
  )
}
