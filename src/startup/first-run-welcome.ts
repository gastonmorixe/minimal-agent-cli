/**
 * The first-run welcome card with the setup steps of this CLI.
 *
 * It frames the one-time auto-setup (sign-in, mdstream, plugins), so the
 * spinners that follow read as expected setup. The steps mirror exactly what
 * the boot flow does next.
 *
 * @module startup/first-run-welcome
 */

import { maybeShowFirstRunWelcome } from "../ui/chrome/first-run.ts"
import { c } from "../ui/style/ansi.ts"

import { signInStepLabel } from "./provider-presentation.ts"

/** Show the card. Call it only for an interactive cold start. */
export function showFirstRunWelcome(): void {
  maybeShowFirstRunWelcome({
    isInteractive: true,
    steps: [
      // Provider-supplied label: names the default provider's displayName,
      // or a neutral "sign in to your account" when none is registered.
      { label: signInStepLabel() },
      { label: `fetch ${c.bold("mdstream")}, the Markdown renderer` },
      { label: `fetch the extended plugins ${c.dim("(Fetch, Skill, slash-menu, …)")}` },
    ],
  })
}
