import type { ResolvedCommand } from "@minimal-agent/core/plugin-api/types/plugin"

/** Only the literal editor line counts. Never trim or expand it first. */
export function isExitCommand(text: string, selectedId?: string): boolean {
  if (text !== "/exit" && text !== "/quit") return false
  // A different slash menu action owns Enter after arrow navigation.
  return selectedId === undefined || selectedId === `act:${text.slice(1)}`
}

/** The registry also accepts plugin events. Only terminal Enter can confirm a quit. */
export function exitHostCommand(name: "exit" | "quit"): ResolvedCommand {
  const instruction = `Type /${name} and press Enter to quit.`
  return {
    pluginId: "host",
    packageDir: "",
    entryAbsolute: "",
    spec: {
      name,
      summary: instruction,
      handler: { type: "module", path: "", export: "default" },
    },
    invoke: async () => ({ kind: "notice", lines: [instruction] }),
  }
}
