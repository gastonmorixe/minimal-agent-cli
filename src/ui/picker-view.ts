/** Shared presentation for editor completions and modal pickers. The owner handles keys. */
import { effectiveDisplayWidth as width } from "../terminal/nerd-glyph-width.ts"
import { ANSI_CODES, bgRgb, ansiStyle as c } from "../terminal-kit/ansi.ts"
import { resolveHelpColor } from "./help/policy.ts"
import { stripAllTerminalControls } from "./sanitize-scrollback.ts"

export interface PickerView {
  title: string
  rows: readonly {
    id: string
    label: string
    hint?: string
    disabled?: boolean
    confirm?: boolean
  }[]
  /** Index supplied by the owner. Disabled rows can still have focus. */
  selected: number
  actions: readonly { key: string; verb: string }[]
  empty?: string
  /** Limit on item rows, excluding the title, warning and actions. */
  maxRows?: number
  footer?: string
}

const band = bgRgb(55, 45, 85)
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })
const resize = "Resize to confirm"

/** Normalize display fields only. Never rewrite the owner's IDs or replacement text. */
export function sanitizePickerText(text: string): string {
  return stripAllTerminalControls(text)
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
}

/** Cut plain text to `cells` at a grapheme, with `…` at the cut. */
export function clip(text: string, cells: number): string {
  if (cells < 1) return ""
  if (width(text) <= cells) return text
  let prefix = ""
  let left = cells - 1
  for (const { segment } of graphemes.segment(text)) {
    left -= width(segment)
    if (left < 0) break
    prefix += segment
  }
  return `${prefix}…`
}

/** A warning must fit in full words. Stop as soon as it exceeds the available space. */
function warningLines(text: string, cells: number, budget: number): string[] | undefined {
  if (!text) return []
  if (budget < 1) return undefined
  const lines: string[] = []
  let line = ""
  for (const word of text.split(" ")) {
    const next = line ? `${line} ${word}` : word
    if (width(next) <= cells) line = next
    else {
      if (lines.length + 1 >= budget || width(word) > cells) return undefined
      lines.push(line)
      line = word
    }
  }
  return [...lines, line]
}

/** The paint and Enter paths must agree on which confirmation fields are visible. */
function layout(view: PickerView, columns: number, rows: number) {
  const cells = Number.isFinite(columns) ? Math.max(0, Math.floor(columns) - 1) : 0
  const budget = Number.isFinite(rows) ? Math.max(0, Math.floor(rows)) : 0
  const focus = view.rows[view.selected]
  const footer = sanitizePickerText(view.footer ?? "")
  const warning = warningLines(footer, cells, budget - 1)
  const label = focus?.confirm ? sanitizePickerText(focus.label) : ""
  const blocked = Boolean(
    focus?.confirm &&
      (!label ||
        width(label) + 2 > cells ||
        budget < 1 ||
        !warning ||
        (view.footer !== undefined && !footer)),
  )
  const notices = blocked ? [resize] : (warning ?? [clip(footer, cells)])
  return { cells, budget, focus, blocked, notices: budget > 1 ? notices : [] }
}

/** Check before dispatching Enter. A clipped label or missing warning cannot authorize a change. */
export function pickerConfirmationBlocked(
  view: PickerView,
  columns: number,
  rows: number,
): boolean {
  if (!view.rows[view.selected]?.confirm) return false
  return layout(view, columns, rows).blocked
}

function header(
  view: PickerView,
  cells: number,
  start: number,
  end: number,
  color: boolean,
): string {
  const title = clip(sanitizePickerText(view.title), cells)
  const total = view.rows.length
  const position = view.rows[view.selected] ? `${view.selected + 1}/${total}` : String(total)
  const count = color ? ` · ${position}` : ` (${position})`
  const hidden = `${start ? `  ↑${start}` : ""}${end < total ? `  ↓${total - end}` : ""}`
  const spare = cells - width(title)
  if (!color) return width(count) <= spare ? title + count : title
  const badge = width(count + hidden) <= spare ? count + hidden : count
  return c.bold(c.violet(title)) + (width(badge) <= spare ? c.dim(badge) : "")
}

function itemLine(
  item: PickerView["rows"][number],
  active: boolean,
  cells: number,
  color: boolean,
): string {
  const marker = active ? (color ? c.violet("▌") : ">") : color ? c.dim("┊") : " "
  const gutter = cells > 2 ? `${marker} ` : marker
  const room = cells - width(gutter)
  const label = clip(sanitizePickerText(item.label) || "(empty)", room)
  const free = room - width(label)
  const status = item.disabled
    ? ([" (unavailable)", " (off)", " !"].find((s) => s.length <= free) ?? "")
    : ""
  const spare = free - width(status) - 2
  const detail = spare >= 3 ? sanitizePickerText(item.hint ?? "") : ""
  const hint = item.disabled && /^unavailable$/iu.test(detail) ? "" : clip(detail, spare)
  const tail = status + (hint ? `  ${hint}` : "")
  if (!color) return gutter + label + tail
  const name = active ? c.boldBrightWhite(label) : item.disabled ? c.dim(label) : label
  const line = gutter + name + (tail ? c.dim(tail) : "")
  if (!active) return line
  return band + line + " ".repeat(cells - width(line)) + ANSI_CODES.BG_RESET
}

/** Put Enter and Esc first. Preserve caller order for other keys and keep each verb whole. */
function actionLine(view: PickerView, cells: number, color: boolean, allowEnter: boolean): string {
  const separator = color ? c.dim(" · ") : "  "
  const actions = view.actions.map(({ key: raw, verb }) => {
    const key = sanitizePickerText(raw)
    const priority = /^(?:enter|return|↵)$/iu.test(key) ? 0 : /^(?:esc|escape)$/iu.test(key) ? 1 : 2
    return { key, verb, priority }
  })
  let line = ""
  for (const action of actions.sort((a, b) => a.priority - b.priority)) {
    const { key } = action
    if (!key || (!allowEnter && action.priority === 0)) continue
    const verb = sanitizePickerText(action.verb)
    const name = color ? c.violet(key) : key
    const pair = verb ? `${name} ${color ? c.dim(verb) : verb}` : name
    const next = line ? line + separator + pair : pair
    if (width(next) > cells) {
      if (line) continue
      if (width(name) <= cells) return name
      if (/^(?:enter|return)$/iu.test(key)) return color ? c.violet("↵") : clip(key, cells)
      continue
    }
    line = next
  }
  if (line && color && width(line) + 2 <= cells) return `${c.dim("╰")} ${line}`
  return line
}

/** Pass full terminal columns and the actual row budget. Reserve the wrap guard here only. */
export function renderPickerView(view: PickerView, columns: number, rows: number): string[] {
  const { cells, budget, focus, blocked, notices } = layout(view, columns, rows)
  if (!cells || !budget) return []
  const color = resolveHelpColor(process.env, true)
  const actions =
    budget > notices.length + 1
      ? actionLine(view, cells, color, focus !== undefined && !focus.disabled && !blocked)
      : ""
  const available = budget - notices.length - Number(Boolean(actions))
  const showTitle = available > 1 && Boolean(sanitizePickerText(view.title))
  const limit = Math.max(1, Math.floor(view.maxRows ?? available) || 1)
  const size = Math.min(view.rows.length, limit, available - Number(showTitle))
  const center = focus ? view.selected : 0
  const start = Math.min(view.rows.length - size, Math.max(0, center - Math.floor(size / 2)))
  const end = start + size
  const lines: string[] = []
  if (showTitle) lines.push(header(view, cells, start, end, color))
  if (!size) lines.push(clip(sanitizePickerText(view.empty ?? "") || "No matches", cells))
  for (let i = start; i < end; i++) {
    const item = view.rows[i]
    if (blocked && budget === 1) {
      const label = `${sanitizePickerText(item.label)}  ${resize}`
      lines.push(
        itemLine(
          { ...item, label: width(label) + 2 <= cells ? label : resize, hint: "" },
          true,
          cells,
          color,
        ),
      )
    } else lines.push(itemLine(item, i === view.selected, cells, color))
  }
  for (const notice of notices) lines.push(clip(notice, cells))
  if (actions) lines.push(actions)
  return lines
}
