/** Host dimensions in cells. An absent dimension has no known limit. */
export interface Viewport {
  readonly columns?: number
  readonly rows?: number
}

function dimension(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Read the injected output or live TTY first. Ignore synthetic pipe sizes. */
export function readViewport(
  output: Viewport = process.stdout.isTTY ? process.stdout : {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): Viewport {
  const columns = dimension(output.columns) ?? dimension(Number(env.COLUMNS))
  const rows = dimension(output.rows) ?? dimension(Number(env.LINES))
  return {
    ...(columns !== undefined ? { columns } : {}),
    ...(rows !== undefined ? { rows } : {}),
  }
}
