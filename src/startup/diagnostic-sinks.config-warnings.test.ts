/**
 * Startup warnings of the terminal config (`TerminalConfig.warnings`, for
 * example a rejected `keys.promote`) go out once, through the diagnostic bus,
 * after the sinks are attached.
 */

import { describe, expect, it } from "bun:test"
import { createDiagnosticBus, type LogEvent, Severity } from "@minimal-agent/core/host/diagnostics"

import { parseTerminalConfig } from "../config/terminal-config.ts"
import { attachStartupDiagnosticSinks, CONFIG_WARNING_SOURCE } from "./diagnostic-sinks.ts"

async function warningsOf(configWarnings: readonly string[] | undefined): Promise<LogEvent[]> {
  const bus = createDiagnosticBus()
  const seen: LogEvent[] = []
  bus.on("*", (event) => seen.push(event))
  await attachStartupDiagnosticSinks({
    showHeader: false,
    env: {},
    mode: "protocol",
    bus,
    ...(configWarnings ? { configWarnings } : {}),
  })
  return seen.filter((event) => event.source === CONFIG_WARNING_SOURCE)
}

describe("config warnings at startup", () => {
  it("emits each warning once, in order, at Warning severity", async () => {
    const config = parseTerminalConfig({ keys: { promote: "ctrl+c" } })
    expect(config.warnings?.length).toBe(1)
    const events = await warningsOf(config.warnings)
    expect(events.map((event) => event.message)).toEqual(config.warnings ?? [])
    expect(events[0]?.severity).toBe(Severity.Warning)
  })

  it("emits nothing without warnings", async () => {
    expect(await warningsOf(undefined)).toEqual([])
    expect(await warningsOf([])).toEqual([])
  })

  it("main.ts passes the config warnings to the startup sinks", async () => {
    const main = await Bun.file(new URL("../main.ts", import.meta.url)).text()
    expect(main).toContain("configWarnings: userConfig.warnings")
  })
})
