/**
 * Plain patch and file text, made safe and clear for the terminal.
 *
 * Text of a file can hold escape sequences and other control characters. The
 * terminal would obey them, so each one gets a visible form here, before our
 * own colors go around the text.
 *
 * @module terminal-kit/patch-text
 */

/** One of our color sequences (SGR). */
const SGR = "\\x1b\\[[0-9;:]*m"
/**
 * C0 except tab and line feed, DEL, C1, and the bidirectional controls, which
 * can show the text in a false order.
 */
const CONTROL = "[\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u202a-\\u202e\\u2066-\\u2069]"

const CONTROL_RE = new RegExp(CONTROL, "g")
const CONTROL_OR_SGR_RE = new RegExp(`${SGR}|${CONTROL}`, "g")
/** The CR of a CRLF line end. Our own color can close after it. */
const LINE_END_CR_RE = new RegExp(`\\r(?=(?:${SGR})*(?:\\n|$))`, "g")

/** `␛` for ESC, `␡` for DEL, `<U+202E>` for a character with no picture. */
function visibleForm(control: string): string {
  // With `keepColors`, a match of more than one character is a color sequence.
  if (control.length > 1) return control
  const code = control.charCodeAt(0)
  if (code < 0x20) return String.fromCharCode(0x2400 + code)
  if (code === 0x7f) return "\u2421"
  return `<U+${code.toString(16).toUpperCase().padStart(4, "0")}>`
}

/**
 * Give each control character of `text` a visible form. Tabs and line feeds
 * stay. The CR of a CRLF line end goes away, so a CRLF file has no noise.
 * `keepColors` is for text that already has our colors.
 */
export function visibleControls(text: string, opts: { keepColors?: boolean } = {}): string {
  return text
    .replace(LINE_END_CR_RE, "")
    .replace(opts.keepColors ? CONTROL_OR_SGR_RE : CONTROL_RE, visibleForm)
}

/**
 * {@link visibleControls} for a plain patch. The CR at a line end shows only
 * when it is the change: the other side has the same line without it.
 */
export function visiblePatch(patch: string): string {
  if (!patch.includes("\r")) return visibleControls(patch)
  const lines = patch.split("\n")
  const changed = new Set(lines.filter((line) => /^[-+]/.test(line)))
  return lines
    .map((line) => {
      const text = visibleControls(line)
      if (!line.endsWith("\r") || !/^[-+]/.test(line)) return text
      const otherSide = (line[0] === "-" ? "+" : "-") + line.slice(1, -1)
      return changed.has(otherSide) ? `${text}${visibleForm("\r")}` : text
    })
    .join("\n")
}

/** What a row of a unified diff is. `other`: context, a marker, or no diff row. */
export type PatchRowKind = "file" | "hunk" | "removed" | "added" | "other"

const HUNK_RE = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/**
 * The kind of each row of a plain patch. A removed line `-- text` gives the row
 * `--- text`, which looks like a file header. So a file header is only a `---`
 * row and a `+++` row directly before a hunk header. The last two rows of a
 * hunk can look the same: then the counts have one row left on each side.
 */
export function patchRowKinds(lines: readonly string[]): PatchRowKind[] {
  let oldLeft = 0
  let newLeft = 0
  const kinds: PatchRowKind[] = []
  const headerAt = (i: number): boolean =>
    lines[i]?.startsWith("--- ") === true &&
    lines[i + 1]?.startsWith("+++ ") === true &&
    lines[i + 2]?.startsWith("@@") === true
  for (const [i, line] of lines.entries()) {
    const endsHunk = oldLeft === 1 && newLeft === 1
    if (line.startsWith("@@")) {
      const hunk = HUNK_RE.exec(line)
      oldLeft = hunk ? Number(hunk[1] ?? 1) : 0
      newLeft = hunk ? Number(hunk[2] ?? 1) : 0
      kinds.push("hunk")
    } else if (!endsHunk && (headerAt(i) || (kinds[i - 1] === "file" && headerAt(i - 1)))) {
      kinds.push("file")
    } else if (line.startsWith("-")) {
      oldLeft--
      kinds.push("removed")
    } else if (line.startsWith("+")) {
      newLeft--
      kinds.push("added")
    } else {
      if (line === "" || line.startsWith(" ")) {
        oldLeft--
        newLeft--
      } else if (!line.startsWith("\\")) {
        // For example `diff --git`: the hunk is over, also when its counts are wrong.
        oldLeft = 0
        newLeft = 0
      }
      kinds.push("other")
    }
  }
  return kinds
}
