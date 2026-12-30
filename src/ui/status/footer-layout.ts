/** Fit one CLI footer row without a final cut through a field or escape sequence. */

import { effectiveDisplayWidth } from "../../terminal/nerd-glyph-width.ts"
import { sanitizeScrollbackText, stripAllTerminalControls } from "../sanitize-scrollback.ts"
import { c } from "../style/ansi.ts"

/** One plugin reading, with complete alternatives in order of decreasing detail. */
export type FooterPart = {
  readonly role: "quota" | "context" | "model" | "extra"
  readonly variants: readonly string[]
}

/** Only the CLI supplies the session anchor. */
export type FooterIdentity = { readonly sid: string; readonly name?: string }

/** Host inputs that remain available before the first plugin response. */
export type FooterLayout = {
  readonly identity: FooterIdentity
  readonly segments?: readonly string[]
}

const DEFAULT_ORDER = ["quota", "context", "model", "sid"] as const
type Segment = (typeof DEFAULT_ORDER)[number]

function segmentOrder(segments?: readonly string[]): readonly Segment[] {
  const order = new Set<Segment>()
  for (const id of segments ?? []) {
    if (id === "quota" || id === "context" || id === "model" || id === "sid") order.add(id)
  }
  return order.size ? [...order] : DEFAULT_ORDER
}

const MAX_PARTS = 64
const MAX_VARIANTS = 16
const MAX_LENGTH = 2048
const SGR = /\u001b\[[0-9;]{0,64}m/gu
const UNSAFE = /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u

/** Reject the whole field rather than joining text across a cursor command. */
function validField(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_LENGTH) return false
  const text = value.replace(SGR, "")
  return !UNSAFE.test(text) && text.trim() !== ""
}

// A repaint merges the same immutable readings into a new array. Trust only our own copies.
const validated = new WeakSet<object>()

function parsePart(value: unknown): FooterPart | undefined {
  if (!value || typeof value !== "object") return undefined
  if (validated.has(value)) return value as FooterPart
  if (!("role" in value) || !("variants" in value)) return undefined
  const { role, variants } = value
  if (role !== "quota" && role !== "context" && role !== "model" && role !== "extra")
    return undefined
  if (!Array.isArray(variants)) return undefined
  const count = variants.length
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_VARIANTS) return undefined
  const copy: string[] = []
  for (let i = 0; i < count; i++) {
    const field: unknown = variants[i]
    if (!validField(field)) return undefined
    copy.push(field)
  }
  const part = Object.freeze({ role, variants: Object.freeze(copy) })
  validated.add(part)
  return part
}

/** Bound work on untrusted plugin data and copy fields before the plugin can mutate them. */
export function parseFooterParts(value: unknown): readonly FooterPart[] {
  const parts: FooterPart[] = []
  try {
    if (!Array.isArray(value)) return []
    const count = Math.min(value.length, MAX_PARTS)
    for (let i = 0; i < count; i++) {
      try {
        const part = parsePart(value[i])
        if (part) parts.push(part)
      } catch {
        // A throwing getter must not suppress the other windows.
      }
    }
  } catch {
    // Array.isArray can throw on a revoked proxy, as can the length getter.
    return []
  }
  return parts
}

function width(text: string): number {
  return Math.max(effectiveDisplayWidth(text), Bun.stringWidth(Bun.stripANSI(text)))
}

/** Append a complete decoration, including its own gap, without shortening the protected row. */
export function appendFooterSuffix(row: string, suffix: string, cells: number): string {
  if (validField(suffix) && width(row + suffix) <= cells)
    return row + sanitizeScrollbackText(suffix)
  return row
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Reserve one cell for the marker. Never present a partial SID as a full SID. */
function prefix(text: string, cells: number): string {
  let result = ""
  let left = cells - 1
  for (const { segment } of graphemes.segment(text)) {
    left -= width(segment)
    if (left < 0) break
    result += segment
  }
  return result
}

function renderIdentity(identity: FooterIdentity, cells: number): string {
  const sid = stripAllTerminalControls(identity.sid).trim()
  if (!sid || UNSAFE.test(sid)) return ""
  const remaining = cells - width(sid)
  if (remaining < 0) return c.dim(`${prefix(sid, cells)}…`)
  const id = c.dim(sid)
  const name = stripAllTerminalControls(identity.name ?? "").trim()
  if (!name || UNSAFE.test(name)) return id
  const room = remaining - 1
  const size = width(name)
  if (size + 2 <= room) return `${id} ${c.dim("(")}${c.cyan(name)}${c.dim(")")}`
  if (size <= room) return `${id} ${c.cyan(name)}`
  const short = prefix(name, room)
  return short ? `${id} ${c.cyan(`${short}…`)}` : id
}

type Selection = {
  readonly part: FooterPart
  index: number
  cells: number
}

/** Spend at most one upgrade per reading per round, so early windows cannot take every graph. */
function upgrade(selected: Selection[], spare: number): number {
  let changed = true
  while (changed) {
    changed = false
    for (const item of selected) {
      if (!item.index) continue
      const next = width(item.part.variants[item.index - 1]!)
      if (next - item.cells > spare) continue
      spare -= next - item.cells
      item.cells = next
      item.index--
      changed = true
    }
  }
  return spare
}

const MIN_GAP = 2
const WIDE_GAP = 4

/**
 * Fit one row. The host already deducted the wrap cell from `cells`.
 * Allocate in priority order, then emit in config order. The optional tail is raw, without a gap.
 */
export function fitFooter(
  layout: FooterLayout,
  parts: readonly FooterPart[],
  cells: number,
  tail?: string,
): string {
  if (!Number.isFinite(cells) || cells < 1) return ""
  const budget = Math.floor(cells)
  const order = segmentOrder(layout.segments)
  const anchor = order.includes("sid") ? renderIdentity(layout.identity, budget) : ""
  let spare = budget - width(anchor)
  const readings = parseFooterParts(parts)
  const selected: Selection[] = []
  let occupied = Boolean(anchor)
  let missingReading = false
  let gap = order.includes("model") && readings.some((part) => part.role === "model") ? 1 : MIN_GAP
  const reserve = (role: FooterPart["role"]) => {
    // Overage is an optional extra in the quota group, not a new config segment.
    if (!order.includes(role === "extra" ? "quota" : role)) return
    for (const part of readings) {
      if (part.role !== role) continue
      const index = part.variants.length - 1
      const size = width(part.variants[index]!)
      const cost = size + (occupied ? gap : 0)
      if (cost > spare) {
        if (role !== "extra") missingReading = true
        continue
      }
      selected.push({ part, index, cells: size })
      occupied = true
      spare -= cost
    }
  }
  reserve("model")
  const models = selected.slice()
  reserve("context")
  reserve("quota")
  spare = upgrade(models, spare)

  // Tighten gaps only for the model and numeric readings, never to fit a graph or decoration.
  const gaps = Math.max(0, selected.length - (anchor ? 0 : 1))
  const restore = gaps * (MIN_GAP - gap)
  if (restore <= spare) {
    spare -= restore
    gap = MIN_GAP
  }
  let suffix = ""
  if (validField(tail)) {
    const cost = (occupied ? MIN_GAP : 0) + width(tail)
    if (cost <= spare) {
      suffix = sanitizeScrollbackText(tail)
      occupied = true
      spare -= cost
    }
  }
  reserve("extra")
  if (!missingReading && models.every((model) => model.index === 0)) {
    spare = upgrade(selected, spare)
  }

  const fields: string[] = []
  for (const id of order) {
    if (id === "sid" && anchor) fields.push(anchor)
    for (const { part, index } of selected) {
      if (part.role === id || (id === "quota" && part.role === "extra")) {
        fields.push(sanitizeScrollbackText(part.variants[index]!))
      }
    }
  }
  if (spare >= (fields.length - 1) * (WIDE_GAP - gap)) gap = WIDE_GAP
  const row = fields.join(" ".repeat(gap))
  return suffix && row ? `${row}  ${suffix}` : row || suffix
}
