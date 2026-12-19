/**
 * The `prompt.inject` listener of the live REPL (kept out of `repl-live-area.ts`
 * for its 810-line gate).
 *
 * Each inject goes to `onSubmit` with source `"inject"`. The plugin `source`
 * string (for example `cron:<id>`) is given to the control-command check
 * (N2 / SPEC-FLEET-9) as the sender, and is never part of `PromptSource`.
 *
 * Set `ownTurn` to `true` when the inject must run in its own turn. Then the
 * text never drains into a running turn. With no `ownTurn` (intercom, cron,
 * sub-agent wakes), a queued inject can drain into the running turn at a tool
 * boundary. The listener reads `ownTurn` only when it is exactly `true`.
 *
 * @module repl-prompt-inject
 */

import type { SubmitLine } from "./commands/dispatch-submit.ts"

/** The part of the hooks bus this listener needs. */
export interface PromptInjectBus {
  on(
    name: "prompt.inject",
    handler: (ctx: { payload?: { text?: unknown; source?: unknown; ownTurn?: unknown } }) => void,
  ): () => void
}

/**
 * Listen to `prompt.inject` and pass each text to `onSubmit`. Set `ownTurn`
 * to true when the inject must run in its own turn. Then the text never
 * drains into a running turn.
 *
 * @param bus - The plugin hooks bus.
 * @param onSubmit - The live-area submit handler.
 * @returns The dispose function.
 */
export function installPromptInject(bus: PromptInjectBus, onSubmit: SubmitLine): () => void {
  // The plugin source of the inject in flight: the sender of a refused command.
  let injectSource: string | undefined
  return bus.on("prompt.inject", (ctx) => {
    const text = typeof ctx.payload?.text === "string" ? ctx.payload.text : ""
    const from = typeof ctx.payload?.source === "string" ? ctx.payload.source : ""
    const ownTurn = ctx.payload?.ownTurn === true ? true : undefined
    injectSource = from
    try {
      onSubmit(text, [], undefined, "inject", { injectSource, ...(ownTurn ? { ownTurn } : {}) })
    } finally {
      injectSource = undefined
    }
  })
}
