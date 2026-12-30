/** Count physical rows. An exact fill does not start another row. */
export function wrapRows(width: number, columns: number): number {
  if (columns <= 0) return 1
  if (width <= 0) return 1
  return Math.ceil(width / columns)
}

/** Physical row offset of the cursor, measured from the start of the prompt. */
export function cursorRowOffset(promptWidth: number, col: number, columns: number): number {
  if (columns <= 0) return 0
  const total = promptWidth + col
  if (total <= 0) return 0
  // Subtract one so an exact-fill cursor stays on the current row.
  return Math.floor(Math.max(0, total - 1) / columns)
}

/** Visual column inside the current physical row, including its right edge. */
export function cursorVisualCol(promptWidth: number, col: number, columns: number): number {
  if (columns <= 0) return 0
  const total = promptWidth + col
  if (total === 0) return 0
  const mod = total % columns
  // Exact-fill: cursor visually at the right edge of the row.
  return mod === 0 ? columns : mod
}
