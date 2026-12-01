/**
 * Pure terminal key-sequence codec shared by the two raw-stdin consumers
 * ({@link RawInput} in `src/input.ts` and the `EditorController` key
 * dispatcher in `src/editor/key-dispatch.ts`).
 *
 * Covers the two "modified key" encodings modern terminals emit once we
 * enable them at startup:
 *
 *   - kitty keyboard protocol CSI-u sequences (`\x1b[<code>;<mods>u`),
 *     optionally carrying associated text code points;
 *   - xterm `modifyOtherKeys=2` sequences (`\x1b[27;<mods>;<code>~`).
 *
 * It also names the letter chords (Ctrl+X, Alt+X, …) in all three encodings
 * of one physical press, see {@link parseChordKey}.
 *
 * Everything in this module is a pure function of its string input - no
 * terminal state, no timers - so both consumers parse identically and the
 * functions are trivially unit-testable.
 *
 * @module input/key-codec
 */

/**
 * A decoded modified-key event: the key's Unicode code point, the kitty /
 * xterm modifier bitfield (1-based; see {@link hasModifier}), the kitty
 * event type (1 = press, 2 = repeat, 3 = release), and the associated
 * text code points (kitty flag 16), when present.
 */
export type ParsedKey = {
  code: number
  modifiers: number
  eventType: number
  text: string | null
}

/**
 * Parse a kitty CSI-u key sequence (`\x1b[<code>[:alts];<mods>[:event][;<text>]u`).
 * Returns `null` when `seq` is not a well-formed CSI-u key.
 */
export function parseCsiUKey(seq: string): ParsedKey | null {
  if (!seq.endsWith("u")) return null
  const body = seq.slice(2, -1)
  const fields = body.split(";")
  const code = Number(fields[0]?.split(":")[0] ?? "")
  if (!Number.isInteger(code)) return null
  const modParts = fields[1]?.split(":") ?? []
  const modifiers = modParts[0] ? Number(modParts[0]) : 1
  const eventType = modParts[1] ? Number(modParts[1]) : 1
  if (!Number.isInteger(modifiers) || modifiers < 1) return null
  if (!Number.isInteger(eventType) || eventType < 1) return null
  return {
    code,
    modifiers,
    eventType,
    text: parseTextCodePoints(fields[2]),
  }
}

/**
 * Parse an xterm `modifyOtherKeys` sequence (`\x1b[27;<mods>;<code>~`).
 * Returns `null` when `seq` is not a well-formed modifyOtherKeys event.
 */
export function parseXtermOtherKey(seq: string): ParsedKey | null {
  if (!seq.endsWith("~")) return null
  const body = seq.slice(2, -1)
  const fields = body.split(";")
  if (fields.length < 3 || fields[0] !== "27") return null
  const modifiers = Number(fields[1])
  const code = Number(fields[2])
  if (!Number.isInteger(code) || !Number.isInteger(modifiers) || modifiers < 1) return null
  return { code, modifiers, eventType: 1, text: null }
}

/** The modifier of a {@link ChordKey}. */
export type ChordModifier = "ctrl" | "alt"

/**
 * A named letter chord: `Ctrl+<letter>` or `Alt+<letter>`, decoded from any
 * of the three encodings of one physical press.
 */
export type ChordKey = {
  modifier: ChordModifier
  /** Lower-case letter, `a` to `z`. */
  letter: string
  /**
   * The kitty event type: 1 = press, 2 = repeat, 3 = release. A legacy byte
   * and a modifyOtherKeys sequence have no event type and always give 1.
   * Callers that act on a key must act on 1 only.
   */
  eventType: number
}

/**
 * Legacy control bytes that are a Ctrl+letter chord but mean another key:
 * Backspace (`\x08`), Tab (`\x09`), LF (`\x0a`, also Shift+Enter) and CR
 * (`\x0d`, Enter). They never name a chord.
 */
const LEGACY_CTRL_ALIASES: ReadonlySet<number> = new Set([0x08, 0x09, 0x0a, 0x0d])

/** The kitty modifier bits of CapsLock (64) and NumLock (128). They never change a chord. */
const LOCK_BITS = 0b1100_0000

/** The kitty modifier bits that a chord may carry: Shift (1), Alt (2) and Ctrl (4). */
const CHORD_BITS = 0b111

/** The canonical key name of a chord, for example `Ctrl+X` or `Alt+Y`. */
export function chordName(modifier: ChordModifier, letter: string): string {
  return `${modifier === "ctrl" ? "Ctrl" : "Alt"}+${letter.toUpperCase()}`
}

/**
 * Decode one complete input unit into a letter chord. One physical press of
 * Ctrl+X arrives in one of these forms, and all of them decode to
 * `{ modifier: "ctrl", letter: "x" }`:
 *
 *   - legacy byte `\x18` (no extended keys, Terminal.app, screen, mosh);
 *   - kitty CSI-u `\x1b[120;5u`, also `;5:1u` (press), `;69u` (CapsLock) and
 *     `;133u` (NumLock). Lock bits are ignored, repeat (`:2`) and release
 *     (`:3`) keep their event type;
 *   - xterm modifyOtherKeys `\x1b[27;5;120~`, also tmux
 *     `extended-keys-format csi-u`, which is the CSI-u form.
 *
 * Alt+letter arrives as the meta prefix `\x1bx`, as `\x1b[120;3u` or as
 * `\x1b[27;3;120~`.
 *
 * Returns `null` for anything else: a unit with more than one modifier
 * (Ctrl+Shift, Ctrl+Alt), a unit with a Super, Hyper or Meta bit (Cmd+Ctrl+X
 * is not Ctrl+X), Shift+letter, plain text, an upper-case or non-letter code,
 * and the four control bytes that are another key (Backspace, Tab, LF, CR,
 * see {@link LEGACY_CTRL_ALIASES}). The lock bits (CapsLock, NumLock) never
 * count. The input is one unit: a byte, `ESC` + letter, or one whole CSI
 * sequence. The function never splits a stream.
 */
export function parseChordKey(seq: string): ChordKey | null {
  if (seq.length === 1) {
    const byte = seq.charCodeAt(0)
    if (byte < 0x01 || byte > 0x1a || LEGACY_CTRL_ALIASES.has(byte)) return null
    return { modifier: "ctrl", letter: String.fromCharCode(0x60 + byte), eventType: 1 }
  }
  if (seq.length === 2 && seq[0] === "\x1b") {
    const code = seq.charCodeAt(1)
    if (code < 97 || code > 122) return null
    return { modifier: "alt", letter: seq[1] as string, eventType: 1 }
  }
  if (!seq.startsWith("\x1b[")) return null
  const key = parseCsiUKey(seq) ?? parseXtermOtherKey(seq)
  if (!key || key.code < 97 || key.code > 122) return null
  if (((key.modifiers - 1) & ~LOCK_BITS & ~CHORD_BITS) !== 0) return null
  if (hasModifier(key.modifiers, 0)) return null
  const ctrl = hasModifier(key.modifiers, 2)
  const alt = hasModifier(key.modifiers, 1)
  if (ctrl === alt) return null
  return {
    modifier: ctrl ? "ctrl" : "alt",
    letter: String.fromCharCode(key.code),
    eventType: key.eventType,
  }
}

/**
 * Decode a kitty associated-text field (colon-separated decimal code
 * points) into a string. Returns `null` for an absent/empty/malformed
 * field.
 */
export function parseTextCodePoints(field?: string): string | null {
  if (!field) return null
  const codePoints: number[] = []
  for (const part of field.split(":")) {
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0) return null
    codePoints.push(value)
  }
  return codePoints.length > 0 ? String.fromCodePoint(...codePoints) : null
}

/**
 * Test a kitty/xterm modifier bitfield for one modifier bit
 * (0 = shift, 1 = alt, 2 = ctrl). The wire encoding is 1-based, hence
 * the `- 1`.
 */
export function hasModifier(modifiers: number, bit: number): boolean {
  return ((modifiers - 1) & (1 << bit)) !== 0
}

/**
 * True when `char` (a single code point) is a printable character:
 * at or above SPACE and not DEL.
 */
export function isPrintableChar(char: string): boolean {
  const cp = char.codePointAt(0)
  return cp !== undefined && cp >= 0x20 && char !== "\x7f"
}

/** Code-point form of {@link isPrintableChar}. */
export function isPrintableCodePoint(cp: number): boolean {
  return cp >= 0x20 && cp !== 0x7f
}

/**
 * Whether a CSI-u key code is a kitty "functional key": modifiers (Shift
 * 57441, Alt 57443, Super 57444, …), keypad, media and lock keys. Kitty
 * encodes these in the Unicode Private Use Area starting at 57344. They are
 * not text, so a CSI-u event carrying one must never be inserted as a
 * character (a bare Cmd press used to insert U+E064).
 */
export function isKittyFunctionalKey(cp: number): boolean {
  return cp >= 57344 && cp <= 63743
}

/** A CSI-u key code that should be inserted as typed text. */
export function isTypableKeyCode(cp: number): boolean {
  return isPrintableCodePoint(cp) && !isKittyFunctionalKey(cp)
}

/**
 * Index of the final byte of a CSI sequence starting at `input[0]`
 * (`ESC [`): the first byte in `0x40..0x7e` at position 2 or later. Returns
 * `null` while the sequence is still incomplete (caller waits for more
 * bytes).
 */
export function findCsiEnd(input: string): number | null {
  for (let i = 2; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0x40 && code <= 0x7e) return i
  }
  return null
}

/**
 * Length of the longest strict prefix of `pattern` that `text` ends
 * with. Used to hold back a partial bracketed-paste terminator that
 * straddles two stdin chunks.
 */
export function trailingPrefixLength(text: string, pattern: string): number {
  const max = Math.min(text.length, pattern.length - 1)
  for (let len = max; len > 0; len--) {
    if (text.endsWith(pattern.slice(0, len))) return len
  }
  return 0
}
