/**
 * The argv that the session index can hold.
 *
 * Each line of the session index (`index.jsonl`) saves the process argv. Some
 * flag values are secrets (a key) or can hold one (the userinfo, query or
 * fragment of a URL), so they must be cut before the save. A prompt can hold
 * anything, so only its length is saved. Each other long token is cut.
 *
 * @module cli/redact-argv
 */

import { redactDeltaUpstreamUrl } from "@minimal-agent/core/plugin-api/llm/delta-proxy"

import { normalizeArgs } from "./cli-args.ts"
import { FLAGS_NO_VALUE, FLAGS_WITH_VALUES } from "./extract-prompt.ts"
import { builtinArity } from "./registry/arity.ts"

const REDACTED = "[REDACTED]"

/** The number of characters of a token to keep. A longer token is cut. */
export const MAX_SAVED_ARG_CHARS = 256

/** The flag of a prompt. `-p` is its short form. */
const PROMPT_FLAG = "--prompt"

/** The lineage backfill of core reads this path, so it is never cut. */
const UNCUT_FLAG = "--startup-profile"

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

/** The long form of a flag token (`-p` gives `--prompt`). Other tokens stay the same. */
function longForm(token: string): string {
  return builtinArity().shortToLong[token] ?? token
}

/** The form of a prompt to save: its length, not its text. */
function promptLength(text: string): string {
  return `[${text.length} chars]`
}

/** Cut a long token, and say how many characters are not in it. */
function cap(token: string): string {
  const extra = token.length - MAX_SAVED_ARG_CHARS
  return extra > 0 ? `${token.slice(0, MAX_SAVED_ARG_CHARS)}[+${extra} chars]` : token
}

/**
 * The bare positionals of a run, which the CLI reads as a prompt. The parser
 * itself finds them, so a subcommand and its operand (`resume last`) are not in
 * the set. The args after `--host-mode <id>` belong to the host mode.
 */
function positionalPrompts(argv: readonly string[]): ReadonlySet<string> {
  const args = normalizeArgs(argv.slice(2))
  const out = new Set<string>()
  for (let i = 0; i < args.length && args[i] !== "--host-mode"; i++) {
    const token = args[i] ?? ""
    if (FLAGS_WITH_VALUES.has(token)) i++
    else if (!FLAGS_NO_VALUE.has(token) && !token.startsWith("--")) out.add(token)
  }
  return out
}

/**
 * Copy the full process argv (runtime and script first) for the session index:
 *
 * - A key value becomes `[REDACTED]`, and the secret parts of a URL flag value
 *   are cut.
 * - The text of a prompt becomes its length (`[12 chars]`): the value of
 *   `--prompt` and `-p`, a prompt with no flag, and a token that has a flag and
 *   its text together. Known limit: after a flag with no value
 *   (`--mode $EMPTY "text"`) the parser reads the text as the value of that
 *   flag, so it is only cut.
 * - Each other token is cut at {@link MAX_SAVED_ARG_CHARS} characters. The
 *   `--startup-profile` path stays whole.
 *
 * Both forms are covered: `--flag value` and `--flag=value`. A flag token never
 * changes, because the lineage backfill of core looks for `--session-id` and
 * `--prompt`.
 */
export function redactArgv(argv: readonly string[]): string[] {
  const prompts = positionalPrompts(argv)
  const hostMode = argv.indexOf("--host-mode")
  return argv.map((token, i) => {
    const previous = longForm(argv[i - 1] ?? "")
    if (previous === PROMPT_FLAG) return promptLength(token)
    if (KEY_FLAGS.has(previous)) return REDACTED

    // Before the URL rule: after a URL flag with no value, this token can be
    // `--prompt=text`, and the URL rule does not cut its text.
    const eq = token.startsWith("-") ? token.indexOf("=") : -1
    const flag = longForm(token.slice(0, Math.max(eq, 0)))
    if (flag === PROMPT_FLAG) {
      return `${token.slice(0, eq)}=${promptLength(token.slice(eq + 1))}`
    }
    if (isSecretFlag(previous)) return cap(redactValue(previous, token))
    if (previous === UNCUT_FLAG) return token
    if (flag === UNCUT_FLAG) return token

    const secret = redactFlagToken(token)
    if (secret !== undefined) return cap(secret)
    // A flag and its text in one token (`"--prompt my text"`, a shell variable
    // that was not split) is not a flag, so its text can be anything.
    if (i >= 2 && /^-[^\s=]*\s/.test(token)) return promptLength(token)

    if (i >= 2 && (hostMode === -1 || i < hostMode)) {
      if (!FLAGS_WITH_VALUES.has(previous) && prompts.has(token)) return promptLength(token)
      // The parser splits each `--flag=value`. After a flag that takes no value,
      // or one that it does not know, it reads the value as a prompt.
      const value = token.slice(eq + 1)
      if (eq !== -1 && !FLAGS_WITH_VALUES.has(flag) && prompts.has(value)) {
        return `${token.slice(0, eq)}=${promptLength(value)}`
      }
    }
    return cap(token)
  })
}
