/**
 * The argv that a session record can hold.
 *
 * The session meta record saves the process argv. Some flag values are
 * secrets (a key) or can hold one (the userinfo, query or fragment of a URL),
 * so they must be cut before the save.
 *
 * @module cli/redact-argv
 */

import { redactDeltaUpstreamUrl } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

const REDACTED = "[REDACTED]"

/** Flags whose value is a secret. */
const KEY_FLAGS: ReadonlySet<string> = new Set(["--api-key", "--proxy-speedup-key"])

/** Flags whose value is a URL, which can hold a secret. */
const URL_FLAGS: ReadonlySet<string> = new Set([
  "--endpoint",
  "--proxy-speedup-endpoint",
  "--proxy-speedup-upstream",
])

/**
 * Cut the userinfo, query and fragment of a URL. A value with none of them
 * stays as it is. One that is not an http(s) URL has no known limits for the
 * secret part, so all of it is cut.
 */
function redactUrl(value: string): string {
  if (!/[@?#]/.test(value)) return value
  return /^\s*https?:\/\//i.test(value) ? redactDeltaUpstreamUrl(value) : REDACTED
}

/** True when the value of `flag` is a secret or can hold one. */
function isSecretFlag(flag: string): boolean {
  return KEY_FLAGS.has(flag) || URL_FLAGS.has(flag)
}

/**
 * The form of `value` to save when it is the value of a secret flag. After a
 * URL flag with no value (an empty shell variable), the next flag is in the
 * place of the URL, so the value can be a `--flag=value` token.
 */
function redactValue(flag: string, value: string): string {
  if (KEY_FLAGS.has(flag)) return REDACTED
  return redactFlagToken(value) ?? redactUrl(value)
}

/** The form of a `--flag=value` token to save, or `undefined` if it is not one of a secret flag. */
function redactFlagToken(token: string): string | undefined {
  const eq = token.indexOf("=")
  const flag = token.slice(0, Math.max(eq, 0))
  return isSecretFlag(flag) ? `${flag}=${redactValue(flag, token.slice(eq + 1))}` : undefined
}

/**
 * Copy `argv` with each key value replaced by `[REDACTED]`, and with the
 * secret parts of each URL flag value cut. Both forms are covered:
 * `--flag value` and `--flag=value`.
 */
export function redactArgv(argv: readonly string[]): string[] {
  return argv.map((token, i) => {
    const previous = argv[i - 1]
    if (previous !== undefined && isSecretFlag(previous)) return redactValue(previous, token)
    return redactFlagToken(token) ?? token
  })
}
