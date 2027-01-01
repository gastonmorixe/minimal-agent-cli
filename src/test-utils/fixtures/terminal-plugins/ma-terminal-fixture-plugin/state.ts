/** The slots of the fixture plugin. `setup.ts` and `on_work.ts` share them. */
import type { TerminalSlot } from "../../../../ui/terminal/terminal-signals.ts"

export const slots: { title: TerminalSlot | null; status: TerminalSlot | null } = {
  title: null,
  status: null,
}
