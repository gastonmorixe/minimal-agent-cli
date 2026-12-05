/**
 * Child env for e2e spawns: the parent env without any `MINIMAL_AGENT_*` key.
 * A developer shell can set such keys (for example a disabled plugin list).
 * They change the child output and make a spawn test depend on the shell.
 * A test adds back only the keys it sets itself.
 *
 * @module e2e/clean-spawn-env
 */

/**
 * Terminal size keys. A shell inside a narrow pane sets them, and the child
 * then wraps or cuts its output to that width.
 */
const TERMINAL_SIZE_KEYS = new Set(["COLUMNS", "LINES"])

/**
 * Copy `env` and drop every key that starts with `MINIMAL_AGENT_`, and the
 * terminal size keys `COLUMNS` and `LINES`.
 */
export function cleanSpawnEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("MINIMAL_AGENT_") && !TERMINAL_SIZE_KEYS.has(key)) out[key] = value
  }
  return out
}
