/**
 * The marker that a rewind or an undo prints in the scrollback, and the short
 * marker of a resume.
 *
 * The plugin owns each string and sends the full text. This module owns the
 * cells: it cuts and wraps for the terminal width before the print, because a
 * printed row never changes. No row wraps inside a word. A quoted text (the
 * last kept prompt and its reply) is cut with `…`.
 *
 * @module ui/rewind-marker
 */

import { effectiveDisplayWidth as width } from "../terminal/nerd-glyph-width.ts"
import { ansiStyle as c } from "../terminal-kit/ansi.ts"
import { fitDisplayWidth as clip } from "./format/text.ts"
import { sanitizePickerText } from "./picker-view.ts"
import type { RewindMarkerData } from "./rewind-panel-types.ts"

/** The cells of the label column. */
const LABEL_CELLS = 11
/** The cells before the value: the rail, a space and the label. */
const LEAD = LABEL_CELLS + 2
/** From this width, a row shows the prompt and its reply. */
const WIDE = 100
/** Under this width, the lead text of a quoted row has its short form. */
const NARROW = 60
/** Free cells at the right of a quoted row on a wide terminal. */
const RIGHT_MARGIN = 7
/** The maximum cells of the prompt text when its reply is on the same row. */
const PROMPT_CELLS = 58
/** A reply with less room than this does not show. */
const MIN_REPLY_CELLS = 12
const SEP = " · "

/** Cut at a word, then `…`. */
function clipWord(text: string, cells: number): string {
  if (width(text) <= cells) return text
  const words = text.split(" ")
  const joined = (): string => words.join(" ").replace(/[.,]$/, "")
  while (words.length > 1 && width(joined()) + 1 > cells) words.pop()
  return clip(`${joined()}…`, cells)
}

/** Put whole pieces on rows. A piece that is wider than a row is cut. */
function pack(pieces: readonly string[], joiner: string, cells: number): string[] {
  const rows: string[] = []
  let row = ""
  for (const piece of pieces) {
    const next = row ? `${row}${joiner}${piece}` : piece
    if (row && width(next) > cells) {
      rows.push(row)
      row = piece
    } else row = next
  }
  if (row) rows.push(row)
  return rows.map((line) => clip(line, cells))
}

const sentences = (text: string): string[] => text.split(/(?<=\.) (?=\S)/)

/** Whole sentences on rows. A sentence that is too long loses its `(…)`, then it wraps at words. */
function wrapSentences(text: string, cells: number): string[] {
  const pieces = sentences(text).flatMap((sentence) => {
    if (width(sentence) <= cells) return [sentence]
    const short = sentence.replace(/ \([^()]*\)(?=\.?$)/, "")
    return pack(short.split(" "), " ", cells)
  })
  return pack(pieces, " ", cells)
}

/** One row: the last sentences go first, then the last ` · ` parts. */
function fitFacts(text: string, cells: number): string {
  const kept = sentences(text)
  while (kept.length > 1 && width(kept.join(" ")) > cells) kept.pop()
  const fact = kept.join(" ")
  const parts = fact.split(SEP)
  const end = fact.endsWith(".") ? "." : ""
  const joined = (): string => `${parts.join(SEP).replace(/\.$/, "")}${end}`
  while (parts.length > 1 && width(joined()) > cells) parts.pop()
  return clip(joined(), cells)
}

/**
 * A row with a quoted prompt: `❯ 5 "prompt" · "reply"`, with a possible text
 * before it. A narrow terminal shows only the prompt.
 *
 * @returns The value, or null when the text does not have this form.
 */
function fitExchange(text: string, columns: number): string | null {
  const form = /^(.*?)(❯ (?:\d+ )?)"(.*)"$/.exec(text)
  if (!form) return null
  const [, before = "", head = "", quoted = ""] = form
  const split = quoted.indexOf(`"${SEP}"`)
  const prompt = split < 0 ? quoted : quoted.slice(0, split)
  const reply = split < 0 ? "" : quoted.slice(split + SEP.length + 2)
  const lead = (columns < NARROW ? before.replace(/(?<=\. ).*$/, "") : before) + head
  if (columns >= WIDE && reply) {
    const first = `${lead}"${clipWord(prompt, PROMPT_CELLS)}"${SEP}`
    const room = columns - RIGHT_MARGIN - LEAD - width(first) - 2
    if (room >= MIN_REPLY_CELLS) return `${first}"${clipWord(reply, room)}"`
  }
  const room = columns - LEAD - width(lead) - 2
  // The cut text keeps 2 free cells, as in the design.
  const value = `${lead}"${width(prompt) <= room ? prompt : clip(prompt, room - 2)}"`
  return clip(value, columns - LEAD)
}

function titleRows(title: string, columns: number): string[] {
  const [head = "", ...facts] = title.split(SEP)
  return pack([head, ...facts], SEP, Math.max(1, columns - 2)).map((row, i) => {
    const [first = "", ...rest] = row.split(SEP)
    const act = /^(↶ \S+)(.*)$/.exec(first)
    const start = i > 0 ? `  ${c.dim(first)}` : act ? c.violet(act[1] ?? "") + act[2] : first
    return [start, ...rest.map((fact) => c.dim(fact))].join(c.dim(SEP))
  })
}

function valueRows(label: string, text: string, columns: number): string[] {
  const cells = Math.max(1, columns - LEAD)
  const exchange = fitExchange(text, columns)
  if (exchange !== null) return [exchange]
  // `Stays` is one row. The row with no label after it is the live work (RW-079).
  if (label === "Stays" || label === "") return [fitFacts(text, cells)]
  return wrapSentences(text, cells)
}

const widthOf = (columns: number): number =>
  Number.isFinite(columns) ? Math.max(LEAD + 1, Math.floor(columns)) : 80

/**
 * Compose the marker of a rewind or an undo for one terminal width.
 *
 * @param data - The texts of the plugin, not cut.
 * @param columns - The terminal width.
 * @returns The styled rows: the title, the labeled rows and the way back.
 */
export function composeRewindMarker(data: RewindMarkerData, columns: number): string[] {
  const cols = widthOf(columns)
  const rows = titleRows(sanitizePickerText(data.title), cols)
  for (const row of data.rows) {
    const label = clip(sanitizePickerText(row.label), LABEL_CELLS)
    for (const [i, value] of valueRows(label, sanitizePickerText(row.text), cols).entries()) {
      const name = i === 0 ? label : ""
      const cell = name + " ".repeat(LABEL_CELLS - width(name))
      rows.push(`${c.dim("┊")} ${c.violet(cell)}${value.replace(/^●/, c.sky("●"))}`)
    }
  }
  const tail = clip(sanitizePickerText(data.tail ?? ""), cols - 2)
  if (tail) {
    const [, command = "", rest = ""] = /^(\/\S+(?: again)?)?(.*)$/.exec(tail) ?? []
    rows.push(`${c.dim("╰")} ${command && c.violet(command)}${rest && c.dim(rest)}`)
  }
  return rows
}

const two = (value: number): string => String(value).padStart(2, "0")

/** The fields of a past rewind or undo that its marker shows. */
type ReplayRecord = {
  kind: "history_edit" | "history_restore"
  ts: string
  backupSid?: string
  removed?: { firstNumber: number }
}

/**
 * Compose the marker that a resume prints for a past rewind or undo. A record
 * of an older build has no `removed` field. Only that one shows a session id,
 * because `/undo` cannot bring its chat back.
 *
 * @param record - The `history_edit` or `history_restore` record.
 * @param columns - The terminal width.
 * @returns One styled row, or two when the id does not fit on the first row.
 */
export function composeReplayMarker(record: ReplayRecord, columns: number): string[] {
  const at = new Date(record.ts)
  const time = Number.isNaN(at.getTime()) ? "" : `${two(at.getHours())}:${two(at.getMinutes())}`
  const number = record.removed?.firstNumber ?? 0
  const head =
    record.kind === "history_restore"
      ? "↶ Undo"
      : `↶ Rewound${number > 0 ? ` to prompt ${number}` : ""}`
  const cols = widthOf(columns)
  const title = [head, time].filter(Boolean).join(SEP)
  const rows = titleRows(title, cols)
  const id = sanitizePickerText(record.backupSid ?? "")
  if (record.kind === "history_restore" || record.removed || !id) return rows
  const resume = `minimal-agent --resume ${id}`
  if (width(title) + width(SEP) + width(resume) <= cols) {
    return [`${rows.join("")}${c.dim(SEP + resume)}`]
  }
  // The id is never cut: the user must be able to copy it.
  return [...rows, `  ${c.dim(resume)}`]
}
