/**
 * The switch of the new rewind flow in the CLI. The rewind plugin has the same
 * switch in `ma-history-edit-plugin/lib/flag.ts`.
 *
 * @module repl-rewind-flag
 */

/** The wish when the env variable is absent. */
export const REWIND_UX_DEFAULT: boolean = false

/**
 * Tell if the user wants the new rewind flow.
 *
 * @param env - The environment. `MINIMAL_AGENT_REWIND_UX` is `1` for on and `0` for off.
 * @returns The wish. Each other value gives {@link REWIND_UX_DEFAULT}.
 */
export function rewindUxWish(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.MINIMAL_AGENT_REWIND_UX
  if (value === "1") return true
  if (value === "0") return false
  return REWIND_UX_DEFAULT
}
