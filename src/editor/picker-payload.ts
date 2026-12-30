import { type PickerView, sanitizePickerText } from "../ui/picker-view.ts"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Copy plugin data before the editor retains it. Only modal rows can request confirmation. */
export function readPickerView(
  payload: unknown,
  kind: "modal" | "completion",
  displayText: (text: string) => string,
): PickerView | null {
  if (!isRecord(payload)) return null
  const { rows, selected, empty, footer, maxRows } = payload
  // Older modal producers send neither a title nor an action list.
  const { title = kind === "modal" ? "" : undefined, actions = kind === "modal" ? [] : undefined } =
    payload
  if (typeof title !== "string" || !Array.isArray(rows) || !Array.isArray(actions)) return null
  if (typeof selected !== "number" || !Number.isInteger(selected)) return null
  if (selected < 0 || selected >= Math.max(1, rows.length)) return null
  if (empty !== undefined && typeof empty !== "string") return null
  if (footer !== undefined && typeof footer !== "string") return null
  if (
    maxRows !== undefined &&
    (typeof maxRows !== "number" || !Number.isSafeInteger(maxRows) || maxRows < 1)
  ) {
    return null
  }

  const items: PickerView["rows"][number][] = []
  for (const row of rows) {
    if (!isRecord(row)) return null
    const { id, label, hint, disabled, confirm } = row
    if (typeof id !== "string" || typeof label !== "string") return null
    if (hint !== undefined && typeof hint !== "string") return null
    if (disabled !== undefined && typeof disabled !== "boolean") return null
    if (confirm !== undefined && (kind !== "modal" || typeof confirm !== "boolean")) return null
    // Expand paste chips before stripping controls. Never rewrite the selection id.
    items.push({
      id,
      label: sanitizePickerText(displayText(label)),
      ...(hint === undefined ? {} : { hint: sanitizePickerText(displayText(hint)) }),
      ...(disabled === undefined ? {} : { disabled }),
      ...(confirm === undefined ? {} : { confirm }),
    })
  }
  const bindings: PickerView["actions"][number][] = []
  for (const action of actions) {
    if (!isRecord(action)) return null
    const { key, verb } = action
    if (typeof key !== "string" || typeof verb !== "string") return null
    bindings.push({ key: sanitizePickerText(key), verb: sanitizePickerText(verb) })
  }
  return {
    title: sanitizePickerText(title),
    rows: items,
    selected,
    actions: bindings,
    ...(empty === undefined ? {} : { empty: sanitizePickerText(empty) }),
    ...(footer === undefined ? {} : { footer: sanitizePickerText(footer) }),
    ...(maxRows === undefined ? {} : { maxRows }),
  }
}
