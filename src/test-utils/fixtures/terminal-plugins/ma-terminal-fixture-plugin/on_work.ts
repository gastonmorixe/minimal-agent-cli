/** Show `work.didChange` in the status record. */
import type { WorkDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"

import { slots } from "./state.ts"

/** The `work.didChange` hook. */
export default function onWork(payload: WorkDidChangePayload): void {
  const state = payload.state === "active" ? "working" : "idle"
  slots.status?.write(`state=${state}:app=fixture`)
}
