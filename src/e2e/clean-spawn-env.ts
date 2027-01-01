/**
 * Child env for e2e spawns: the parent env without any `MINIMAL_AGENT_*` key.
 * A developer shell can set such keys (for example a disabled plugin list).
 * They change the child output and make a spawn test depend on the shell.
 * A test adds back only the keys it sets itself.
 *
 * @module e2e/clean-spawn-env
 */

/**
 * Key prefixes that a child must not get. With a `REX_*` key, a child can
 * find the real Rex server and rename the pane of the developer.
 */
const DROPPED_PREFIXES = ["MINIMAL_AGENT_", "REX_"] as const

/**
 * `COLUMNS` and `LINES`: a shell inside a narrow pane sets them, and the child
 * then wraps or cuts its output to that width. `OSC7577_TOKEN` is a Rex secret.
 */
const DROPPED_KEYS = new Set(["COLUMNS", "LINES", "OSC7577_TOKEN"])

/**
 * Copy `env` and drop every key that starts with `MINIMAL_AGENT_` or `REX_`,
 * the terminal size keys `COLUMNS` and `LINES`, and `OSC7577_TOKEN`.
 */
export function cleanSpawnEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (DROPPED_KEYS.has(key)) continue
    if (DROPPED_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    out[key] = value
  }
  return out
}
