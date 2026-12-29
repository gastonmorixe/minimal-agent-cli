import { describe, expect, it } from "bun:test"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { dumpView } from "../logging/request-dump-model.ts"
import { CACHE, snapOf, tool } from "../ui/status/debug-dump.fixtures.ts"
import { renderDumpBlock } from "../ui/status/debug-dump.ts"
import { renderInspect } from "./inspect-render.ts"

const snapshot = snapOf({
  model: "test-model",
  tools: [tool("Read", "Read a file")],
  system: [{ type: "text", text: "Test instructions", ...CACHE }],
  messages: [{ role: "user", content: `First line\n${"word ".repeat(100)}last word` }],
})

describe("sessions inspect terminal output", () => {
  it("matches the compact debug frame with the recorded time and optional color", () => {
    const ts = 1700000000000
    const view = dumpView(snapshot, { lines: false, ts })
    const frame = `${renderDumpBlock(view).join("\n")}\n`
    expect(renderInspect(snapshot, { color: true, ts })).toBe(frame)
    expect(renderInspect(snapshot, { ts })).toBe(stripAnsi(frame))
  })

  it("clips compact rows and wraps verbose text without losing its end", () => {
    const width = 64
    const compact = renderInspect(snapshot, { width })
    expect(compact).toContain("First line")
    expect(compact).not.toContain("last word")
    expect(compact.split("\n").every((line) => displayWidth(line) <= width)).toBe(true)
    const verbose = renderInspect(snapshot, { verbose: true, width, color: true })
    const view = dumpView(snapshot, { lines: true })
    const rows = renderDumpBlock(view, undefined, { enabled: true, wrapWidth: width })
    expect(verbose).toBe(`${rows.join("\n")}\n`)
    expect(stripAnsi(verbose)).toContain("last word")
  })

  it("does not pass terminal control codes from saved text through the colored frame", () => {
    const unsafe = snapOf({ messages: [{ role: "user", content: "hello\x1b[2J\x07" }] })
    for (const verbose of [false, true]) {
      const frame = renderInspect(unsafe, { verbose, color: true })
      expect(frame).toContain("hello")
      expect(frame).not.toContain("\x1b[2J")
      expect(frame).not.toContain("\x07")
    }
  })
})
