/** Claim the title and the status, and show the result of the probe in the title. */
import type { TerminalSignals } from "../../../../ui/terminal/terminal-signals.ts"
import { slots } from "./state.ts"

/** The `ui.setup` entry. */
export default function setup(ctx: { terminal?: TerminalSignals }): void {
  slots.title = ctx.terminal?.claim(2) ?? null
  slots.status = ctx.terminal?.claim(7501, { crash: "state=error:app=fixture" }) ?? null
  slots.title?.write("fixture")
  slots.status?.write("state=idle:app=fixture")
  ctx.terminal?.onProbe((probe) => {
    if (probe.settled) slots.title?.write(`probe ${probe.name} ${probe.status}`)
  })
}
