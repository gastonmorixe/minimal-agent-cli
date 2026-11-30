/**
 * Terminal settings from the user config file.
 *
 * Core `loadUserConfig` reads the runtime keys (model, provider, effort,
 * plugin sync, and so on). The keys below only change how the terminal
 * looks or behaves, so the CLI owns them (S41 follow-up). This module reads
 * the same file (`configPath()` from core) with the same JSONC parser and
 * the same lenient rules: a missing, unreadable, or malformed file gives
 * `{}`, a bad value is dropped, unknown keys are ignored. It never throws.
 *
 * Keys and their readers:
 * - `spinner`: spinner preset (`cli/parse-argv.ts`).
 * - `formatter`: formatter command. Parsed for completeness, no reader now.
 * - `formatterArgs`: extra args for the markdown formatter (`cli/parse-argv.ts`).
 * - `header`: startup tree on or off (`cli/non-interactive-defaults.ts`).
 * - `autoAsk`: the editor auto-ASK heuristic (`startup/live-repl.ts`).
 * - `skipQuota`: skip the startup quota row (`main.ts`).
 * - `nerdGlyphCells`: Nerd Font glyph width, 1, 2, or "auto" (`startup/live-repl.ts`).
 * - `scrollback.submittedAt`: the prompt timestamp style (`ui/scrollback-submitted-at.ts`).
 * - `diffWrapLines`: wrap cap for diff rows (`ui/tool-transcript/diff-rows.ts`, set in `main.ts`).
 * - `keys.promote`: the key that moves a running tool call to the background.
 *   Parsed to a {@link PromoteKey}. No reader yet, the live area reads it later.
 *
 * `statusBar` is not here: the quota-status plugin reads it from the file
 * itself.
 *
 * @module config/terminal-config
 */

import { existsSync, readFileSync } from "node:fs"

import { configPath, loadUserConfig, type UserConfig } from "@minimal-agent/core/host/config"
import { parseJsonc } from "@minimal-agent/core/plugin-api/utils/jsonc"
import { parseFormatterCommand } from "@minimal-agent/core/plugin-api/utils/shell-args"

import { type ChordModifier, chordName } from "../input/key-codec.ts"

/**
 * Configured rendering style for submitted prompt timestamps.
 *
 * - `"inline-locale"`: a dim stamp before the prompt arrow (the default).
 * - `"off"` / `false`: no stamp.
 */
export type SubmittedAtStyle = false | "off" | "inline-locale"

/**
 * The resolved promote key: one letter chord that moves a running tool call
 * to the background. The live area matches a decoded key (`parseChordKey` in
 * `input/key-codec.ts`) against `modifier` and `letter`, and shows `label` in
 * the hint text.
 */
export interface PromoteKey {
  modifier: ChordModifier
  /** Lower-case letter, `a` to `z`. */
  letter: string
  /** The canonical key name for the capture stack: `Ctrl+X`, `Alt+Y`. */
  name: string
  /** The config text and hint text: `ctrl+x`, `alt+y`. */
  label: string
}

/** Build the {@link PromoteKey} of one chord. */
function promoteKeyOf(modifier: ChordModifier, letter: string): PromoteKey {
  return { modifier, letter, name: chordName(modifier, letter), label: `${modifier}+${letter}` }
}

/** The promote key when `keys.promote` is unset or rejected: Ctrl+X. */
export const DEFAULT_PROMOTE_KEY: PromoteKey = promoteKeyOf("ctrl", "x")

/** The `keys.promote` grammar: `ctrl+<letter>` or `alt+<letter>`, lower case. */
const PROMOTE_KEY_GRAMMAR = /^(ctrl|alt)\+([a-z])$/

/**
 * `keys.promote` values that name a key the CLI already uses, with the reason.
 * The letters are the keys from the design (PROPOSAL 10.1): the ctrl letters
 * whose bytes are other keys (h, i, j, m), the bound ctrl letters and the bound
 * alt letters. Ctrl+B, Ctrl+Z, Ctrl+S and Ctrl+Q are also here, because a
 * terminal multiplexer, the shell or the tty owns them. The non-letter names
 * (`ctrl+[`, `esc`, `enter`, `tab`, `ctrl+\`) fail the grammar, but a named
 * reason helps the user more than the grammar text.
 */
const PROMOTE_KEY_CONFLICTS: ReadonlyMap<string, string> = new Map([
  ["ctrl+a", "line start"],
  ["ctrl+b", "the tmux prefix and the background key of other agent CLIs"],
  ["ctrl+c", "abort and quit"],
  ["ctrl+d", "delete forward"],
  ["ctrl+e", "line end"],
  ["ctrl+h", "Backspace (byte 0x08)"],
  ["ctrl+i", "Tab (byte 0x09)"],
  ["ctrl+j", "Enter and Shift+Enter (byte 0x0a)"],
  ["ctrl+k", "kill to line end"],
  ["ctrl+m", "Enter (byte 0x0d)"],
  ["ctrl+q", "tty flow control (XON)"],
  ["ctrl+r", "history search"],
  ["ctrl+s", "tty flow control (XOFF)"],
  ["ctrl+u", "kill to line start"],
  ["ctrl+v", "clipboard paste"],
  ["ctrl+w", "delete word"],
  ["ctrl+z", "suspend, which users expect"],
  ["alt+b", "word left"],
  ["alt+f", "word right"],
  ["alt+m", "interrupt and apply mode"],
  ["ctrl+[", "Esc (byte 0x1b)"],
  ["ctrl+\\", "show hidden"],
  ["esc", "Esc"],
  ["escape", "Esc"],
  ["enter", "Enter"],
  ["return", "Enter"],
  ["tab", "Tab"],
])

/** The outcome of {@link parsePromoteKey}. */
export interface PromoteKeyParse {
  /** The resolved key. `null`: the key is off (the value was `""`). */
  key: PromoteKey | null
  /** One load warning when the value was rejected, else `undefined`. */
  warning?: string
}

/**
 * Parse one `keys.promote` value.
 *
 * - `"ctrl+<letter>"` or `"alt+<letter>"` (lower case): that key.
 * - `""`: no key, the shortcut is off (`/bg` still works).
 * - A key from the conflict list, a non-string, or any text that fails the
 *   grammar: {@link DEFAULT_PROMOTE_KEY} and one warning that names the value
 *   and the fallback.
 */
export function parsePromoteKey(value: unknown): PromoteKeyParse {
  const fallback = `Using "${DEFAULT_PROMOTE_KEY.label}".`
  if (typeof value !== "string") {
    const got = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    return {
      key: DEFAULT_PROMOTE_KEY,
      warning: `keys.promote: expected a string, got ${got}. ${fallback}`,
    }
  }
  if (value === "") return { key: null }
  const conflict = PROMOTE_KEY_CONFLICTS.get(value)
  if (conflict !== undefined) {
    return {
      key: DEFAULT_PROMOTE_KEY,
      warning: `keys.promote: "${value}" is already ${conflict}. ${fallback}`,
    }
  }
  const match = PROMOTE_KEY_GRAMMAR.exec(value)
  if (match === null) {
    return {
      key: DEFAULT_PROMOTE_KEY,
      warning: `keys.promote: "${value}" is not a key. Use "ctrl+<letter>" or "alt+<letter>" in lower case, or "" to turn it off. ${fallback}`,
    }
  }
  return { key: promoteKeyOf(match[1] as ChordModifier, match[2] as string) }
}

/**
 * The key settings of the user config file. `promote` is set only when the
 * file has a `keys.promote` value. `null` means the user turned the key off.
 * Use {@link resolvePromoteKey} to read it with the default.
 */
export interface KeysConfig {
  promote?: PromoteKey | null
}

/** The terminal keys of the user config file. */
export interface TerminalConfig {
  /** Spinner preset name. */
  spinner?: string
  /** Formatter command. */
  formatter?: string
  /**
   * Extra args appended to the formatter command after resolution (for
   * example `["--table-fit"]`). Accepts a string array (preferred) or a
   * shell-style string. Override with `--formatter-args` or
   * `MINIMAL_AGENT_FORMATTER_ARGS`.
   */
  formatterArgs?: string[]
  /**
   * Show the startup tree. Unset: on for interactive sessions, off for
   * non-interactive ones. Override with `--header` / `--no-header` or
   * `MINIMAL_AGENT_HEADER=0|1`.
   */
  header?: boolean
  /**
   * Header template (`%%name%%` placeholders) that replaces the startup
   * tree. A plugin renders it. Override with `--header-format` or
   * `MINIMAL_AGENT_HEADER_FORMAT`.
   */
  headerFormat?: string
  /**
   * Auto-ASK heuristic. `true` or unset: on. `false`: off. Override with
   * `MINIMAL_AGENT_AUTO_ASK=0`.
   */
  autoAsk?: boolean
  /** Skip the startup quota check. */
  skipQuota?: boolean
  /**
   * Cell width of a Nerd Font private-use glyph: `1`, `2`, or `"auto"`
   * (probe at startup). Override with `MINIMAL_AGENT_NERD_GLYPH_CELLS`.
   */
  nerdGlyphCells?: 1 | 2 | "auto"
  /**
   * Transcript rows one Edit/Write/ShowDiff diff line may wrap onto before
   * it is cut with a `...(+Nch)` hint. Positive integer, default 5.
   * Override with `MINIMAL_AGENT_DIFF_WRAP_LINES`.
   */
  diffWrapLines?: number
  /** Scrollback settings for submitted user prompts. */
  scrollback?: {
    submittedAt?: SubmittedAtStyle
  }
  /**
   * Key bindings. Read at startup, no runtime reload. `keys.promote` is
   * `"ctrl+<letter>"`, `"alt+<letter>"` or `""` (off), default `"ctrl+x"`.
   */
  keys?: KeysConfig
  /**
   * Load warnings of the terminal keys, in file order (a rejected
   * `keys.promote`, for example). The host prints them once at startup. Set
   * only when there is at least one.
   */
  warnings?: string[]
}

/** The config the CLI uses: the core runtime keys plus the terminal keys. */
export type CliUserConfig = UserConfig & TerminalConfig

/**
 * Normalize the raw `scrollback.submittedAt` value. Returns the value when
 * it is an accepted literal, otherwise `undefined`. Never throws.
 */
export function normalizeSubmittedAtStyle(value: unknown): SubmittedAtStyle | undefined {
  if (value === false || value === "off" || value === "inline-locale") return value
  return undefined
}

/** True for a plain JSON object. */
function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x)
}

/** Read and parse the config file. `undefined` for any failure. */
function readConfigObject(): Record<string, unknown> | undefined {
  const path = configPath()
  if (!existsSync(path)) return undefined
  try {
    const parsed = parseJsonc(readFileSync(path, "utf-8"))
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * The promote key to use: the configured key, `null` when the user turned it
 * off, else {@link DEFAULT_PROMOTE_KEY}.
 */
export function resolvePromoteKey(config: Pick<TerminalConfig, "keys">): PromoteKey | null {
  const promote = config.keys?.promote
  return promote === undefined ? DEFAULT_PROMOTE_KEY : promote
}

/** Pick and validate the terminal keys from a parsed config object. */
export function parseTerminalConfig(obj: Record<string, unknown>): TerminalConfig {
  const out: TerminalConfig = {}
  if (typeof obj.spinner === "string" && obj.spinner.length > 0) out.spinner = obj.spinner
  if (typeof obj.formatter === "string" && obj.formatter.length > 0) out.formatter = obj.formatter
  // formatterArgs: a string[] (empty and non-string entries dropped) or a
  // shell-style string. Any other shape is ignored.
  if (Array.isArray(obj.formatterArgs)) {
    const arr = obj.formatterArgs.filter((a): a is string => typeof a === "string" && a.length > 0)
    if (arr.length > 0) out.formatterArgs = arr
  } else if (typeof obj.formatterArgs === "string" && obj.formatterArgs.length > 0) {
    const parsed = parseFormatterCommand(obj.formatterArgs)
    if (parsed.length > 0) out.formatterArgs = parsed
  }
  if (typeof obj.header === "boolean") out.header = obj.header
  if (typeof obj.headerFormat === "string" && obj.headerFormat.trim() !== "") {
    out.headerFormat = obj.headerFormat
  }
  if (typeof obj.autoAsk === "boolean") out.autoAsk = obj.autoAsk
  if (typeof obj.skipQuota === "boolean") out.skipQuota = obj.skipQuota
  // nerdGlyphCells: the numbers 1 or 2, or the string "auto". The strings
  // "1" / "2" are rejected to keep the surface tight.
  if (obj.nerdGlyphCells === 1 || obj.nerdGlyphCells === 2 || obj.nerdGlyphCells === "auto") {
    out.nerdGlyphCells = obj.nerdGlyphCells
  }
  if (
    typeof obj.diffWrapLines === "number" &&
    Number.isInteger(obj.diffWrapLines) &&
    obj.diffWrapLines >= 1
  ) {
    out.diffWrapLines = obj.diffWrapLines
  }
  if (isRecord(obj.scrollback)) {
    const submittedAt = normalizeSubmittedAtStyle(obj.scrollback.submittedAt)
    if (submittedAt !== undefined) out.scrollback = { submittedAt }
  }
  const warnings: string[] = []
  if (obj.keys !== undefined && !isRecord(obj.keys)) {
    warnings.push("keys: expected an object, ignored.")
  } else if (isRecord(obj.keys) && obj.keys.promote !== undefined) {
    const { key, warning } = parsePromoteKey(obj.keys.promote)
    out.keys = { promote: key }
    if (warning !== undefined) warnings.push(warning)
  }
  if (warnings.length > 0) out.warnings = warnings
  return out
}

/** Read the terminal keys from the user config file. Never throws. */
export function loadTerminalConfig(): TerminalConfig {
  const obj = readConfigObject()
  return obj ? parseTerminalConfig(obj) : {}
}

/** Read the full CLI config: core runtime keys plus the terminal keys. */
export function loadCliUserConfig(): CliUserConfig {
  return { ...loadUserConfig(), ...loadTerminalConfig() }
}
