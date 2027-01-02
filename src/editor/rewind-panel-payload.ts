/**
 * Reads the rewind panel of an `editor.picker.set` payload.
 *
 * A plugin sends the payload, so each field is checked and copied. One bad
 * field makes the full view null. Each text is cleaned, and an id never
 * changes. Unknown fields are dropped.
 *
 * @module editor/rewind-panel-payload
 */
import { sanitizePickerText } from "../ui/picker-view.ts"
import type {
  RewindMarkerData,
  RewindPanelView,
  RewindRow,
  StripRow,
  TextPart,
} from "../ui/rewind-panel-types.ts"
import { sanitizeTextPart } from "../ui/rewind-panel-view.ts"

type Fields = Record<string, unknown>
type DisplayText = (text: string) => string

/** Thrown inside this module only. `readRewindPanel` turns it into null. */
class BadField extends Error {}

function bad(name: string): never {
  throw new BadField(name)
}

function record(value: unknown, name: string): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return bad(name)
  return value as Fields
}

function list<T>(value: unknown, name: string, read: (item: unknown) => T): T[] {
  return Array.isArray(value) ? value.map((item) => read(item)) : bad(name)
}

const string = (value: unknown, name: string): string =>
  typeof value === "string" ? value : bad(name)

function count(value: unknown, name: string): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : bad(name)
}

const flag = (value: unknown, name: string): boolean =>
  typeof value === "boolean" ? value : bad(name)

function oneOf<const T extends string>(value: unknown, name: string, allowed: readonly T[]): T {
  return allowed.find((item) => item === value) ?? bad(name)
}

/** An object with the field, or with no field when the value is absent. */
function optional<K extends string, T>(
  from: Fields,
  name: K,
  read: (value: unknown, name: string) => T,
): { [P in K]?: T } {
  const value = from[name]
  return value === undefined ? {} : ({ [name]: read(value, name) } as { [P in K]?: T })
}

function readers(displayText: DisplayText) {
  const text = (value: unknown, name: string): string =>
    sanitizePickerText(displayText(string(value, name)))

  const textPart = (value: unknown): TextPart => {
    const part = record(value, "part")
    return {
      text: sanitizeTextPart(displayText(string(part.text, "text"))),
      ...optional(part, "tone", (tone, name) => oneOf(tone, name, ["chip", "chipLost"])),
    }
  }

  const row = (value: unknown): RewindRow => {
    const from = record(value, "row")
    const id = () => string(from.id, "id")
    const time = () => text(from.time, "time")
    const label = () => text(from.text, "text")
    const kind = oneOf(from.kind, "kind", [
      "prompt",
      "removed",
      "older",
      "other",
      "action",
      "compaction",
      "message",
    ])
    switch (kind) {
      case "prompt":
        return {
          kind,
          id: id(),
          number: count(from.number, "number"),
          time: time(),
          parts: list(from.parts, "parts", textPart),
          ...optional(from, "tools", count),
          ...optional(from, "plus", count),
          ...optional(from, "edited", flag),
        }
      case "removed":
        return { kind, id: id(), time: time(), text: label() }
      case "older":
        return { kind, count: count(from.count, "count"), text: label() }
      case "other": {
        const origin = oneOf(from.origin, "origin", ["agent", "peer", "timer", "note"])
        return { kind, id: id(), time: time(), origin, text: label() }
      }
      case "action":
        return { kind, id: id(), label: text(from.label, "label"), hint: text(from.hint, "hint") }
      case "compaction":
        return { kind, time: time() }
      case "message":
        return { kind, text: label() }
      default:
        return kind satisfies never
    }
  }

  const stripRow = (value: unknown): StripRow => {
    const from = record(value, "strip row")
    return {
      ...optional(from, "label", text),
      ...optional(from, "labelTone", (tone, name) => oneOf(tone, name, ["violet", "dim", "gold"])),
      parts: list(from.parts, "parts", (item) => {
        const part = record(item, "part")
        return {
          text: text(part.text, "text"),
          ...optional(part, "tone", (tone, name) =>
            oneOf(tone, name, ["dim", "gold", "sky", "violet"]),
          ),
          ...optional(part, "keep", flag),
        }
      }),
      cut: oneOf(from.cut, "cut", ["parts", "ellipsis"]),
    }
  }

  const marker = (value: unknown): RewindMarkerData => {
    const from = record(value, "marker")
    return {
      title: text(from.title, "title"),
      rows: list(from.rows, "rows", (item) => {
        const line = record(item, "marker row")
        return { label: text(line.label, "label"), text: text(line.text, "text") }
      }),
      ...optional(from, "tail", text),
      // The note is for the model, so its line breaks stay and no chip changes.
      ...optional(from, "note", (note, name) =>
        string(note, name).split("\n").map(sanitizePickerText).join("\n"),
      ),
    }
  }

  const keyRow = (value: unknown): RewindPanelView["keyRow"] => {
    const from = record(value, "keyRow")
    return {
      ...optional(from, "question", text),
      ...optional(from, "busy", text),
      pairs: list(from.pairs, "pairs", (item) => {
        const pair = record(item, "pair")
        return { key: text(pair.key, "key"), verb: text(pair.verb, "verb") }
      }),
    }
  }

  return { text, row, stripRow, marker, keyRow }
}

function readView(from: Fields, displayText: DisplayText): RewindPanelView {
  const read = readers(displayText)
  const title = record(from.title, "title")
  const rows = from.rows === undefined ? undefined : list(from.rows, "rows", read.row)
  // An empty list can have the selection 0, as in the picker.
  const selected = (value: unknown, name: string): number => {
    const index = count(value, name)
    return index < Math.max(1, rows?.length ?? 0) ? index : bad(name)
  }
  return {
    title: {
      text: read.text(title.text, "text"),
      tone: oneOf(title.tone, "tone", ["normal", "error", "warn"]),
      ...optional(title, "tail", read.text),
    },
    ...(rows ? { rows } : {}),
    ...optional(from, "selected", selected),
    strip: list(from.strip, "strip", read.stripRow),
    ...optional(from, "draftRow", read.text),
    keyRow: read.keyRow(from.keyRow),
    ...optional(from, "guardsEnter", flag),
    ...optional(from, "marker", read.marker),
  }
}

/**
 * Read the view from the full payload of `editor.picker.set`, or from the value
 * of its `panel` field. Null when a necessary field is absent or a field is bad.
 */
export function readRewindPanel(
  payload: unknown,
  displayText: (text: string) => string,
): RewindPanelView | null {
  try {
    const from = record(payload, "payload")
    return readView("panel" in from ? record(from.panel, "panel") : from, displayText)
  } catch (error) {
    if (error instanceof BadField) return null
    throw error
  }
}
