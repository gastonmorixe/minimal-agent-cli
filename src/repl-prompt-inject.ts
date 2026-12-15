/**
 * The `prompt.inject` listener of the live REPL (kept out of `repl-live-area.ts`
 * for its 810-line gate).
 *
 * Each inject goes to `onSubmit` with source `"inject"`. The plugin `source`
 * string (for example `cron:<id>`) is given to the control-command check
 * (N2 / SPEC-FLEET-9) as the sender, and is never part of `PromptSource`.
 *
 * @module repl-prompt-inject
 */

import type { SubmitLine } from "./commands/dispatch-submit.ts"

/** The part of the hooks bus this listener needs. */
export interface PromptInjectBus {
  on(
    name: "prompt.inject",
    handler: (ctx: { payload?: { text?: unknown; source?: unknown } }) => void,
  ): () => void
}

/**
 * Listen to `prompt.inject` and pass each text to `onSubmit`.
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
    injectSource = from
    try {
      onSubmit(text, [], undefined, "inject", injectSource)
    } finally {
      injectSource = undefined
    }
  })
}
