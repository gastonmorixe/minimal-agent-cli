import { resolveHelpColor } from "../ui/help/policy.ts"

/** No prompt or provider options are valid on this read-only path. */
export interface InspectArgs {
  target: string
  next: boolean
  verbose: boolean
  color: boolean
}

const switches = new Set(["--debug", "-d", "--verbose", "-v", "--no-color", "--next"])

/** Select inspection before stdin handling. Leave help to the registry. */
export function inspectArgs(argv: readonly string[]): InspectArgs | { error: string } | undefined {
  const words = argv.filter((arg) => !switches.has(arg))
  if (words[0] !== "sessions" || words[1] !== "inspect") return undefined
  if (words.includes("--help") || words.includes("-h")) return undefined
  const target = words[2]
  if (words.length !== 3 || !target || target.startsWith("-")) {
    return { error: "usage: sessions inspect <sid|last> [--next] [--debug] [--verbose]" }
  }
  return {
    target,
    next: argv.includes("--next"),
    verbose: argv.includes("--verbose") || argv.includes("-v"),
    color: resolveHelpColor(process.env, process.stdout.isTTY, argv.includes("--no-color")),
  }
}
