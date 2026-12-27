/**
 * User text in a verbose dump retains wire lines and gets inline references.
 *
 * @module ui/status/debug-dump-inline.test
 */
import { describe, expect, it } from "bun:test"
import { dumpView, MAX_LINE_ROWS } from "../../logging/request-dump-model.ts"
import { stripSizeLabels } from "../../logging/request-dump-size.fixtures.ts"
import { testSideband as sb, sidebandFixturePresent } from "../../test-utils/sideband-fixture.ts"
import { snapOf } from "./debug-dump.fixtures.ts"
import { renderDumpBlock } from "./debug-dump.ts"

function render(text: string, role: "user" | "assistant" = "user"): string[] {
  const content = [
    { type: "text", text: "first block" },
    { type: "text", text },
  ]
  const view = dumpView(snapOf({ messages: [{ role, content }] }), { lines: true, sideband: sb })
  return renderDumpBlock(view, undefined, { enabled: true, sideband: sb }).map((s) =>
    stripSizeLabels(s.replace(/\x1b\[[0-9;]*m/g, "")),
  )
}

const attrs = { name: "ste", ref: "&st", scope: "project" }
const refs = (out: string[]) => out.filter((s) => s.includes("↳ annotation"))

describe.skipIf(!sidebandFixturePresent())("verbose dump: inline user content", () => {
  it("labels a leading expansion only once and leaves the rest of the block as text", () => {
    const text = `${sb.render("prompt", { attrs, body: "saved body" })} after`
    const out = render(text)
    expect(out.some((s) => s.includes("↳ attachment"))).toBe(false)
    expect(refs(out)).toHaveLength(1)
    expect(refs(out)[0]).toContain(`<${sb.name("prompt")}> · name ste · ref &st · scope project`)
    expect(out[out.indexOf(refs(out)[0]) + 1]).toEndWith(`2 │ ${text.split("\n")[0]}`)
    expect(out.some((s) => s.endsWith("3 │ saved body"))).toBe(true)
    expect(out.some((s) => s.endsWith(" after"))).toBe(true)
  })

  it("keeps the wire lines and their numbers across two multiline expansions", () => {
    const a = sb.render("prompt", { attrs, body: "old text\nsecond line" })
    const b = sb.render("prompt", { attrs: { name: "test", ref: "&test" }, body: "next" })
    const text = `start\nα before ${a} between ${b} after`
    const out = render(text)
    const labels = refs(out)
    expect(labels).toHaveLength(2)
    expect(labels[1]).toContain("name test · ref &test")
    const lines = text.split("\n")
    for (const [i, line] of lines.entries()) {
      expect(out.some((s) => s.endsWith(`${i + 2} │ ${line}`))).toBe(true)
    }
    expect(out[out.indexOf(labels[0]) + 1]).toEndWith(`3 │ ${lines[1]}`)
    expect(out[out.indexOf(labels[1]) + 1]).toEndWith(`6 │ ${lines[4]}`)
  })

  it("keeps two inline labels in order on a single source line", () => {
    const text = `before ${sb.render("paste", { attrs: { id: "a" } })} and ${sb.render("paste", { attrs: { id: "b" } })}`
    const out = render(text)
    const labels = refs(out)
    expect(labels).toHaveLength(2)
    expect(labels[0]).toContain("id a")
    expect(labels[1]).toContain("id b")
    expect(out[out.indexOf(labels[1]) + 1]).toEndWith(`2 │ ${text}`)
  })

  it("labels an expansion that ends after the line cap without adding an end tag", () => {
    const body = "line\n".repeat(MAX_LINE_ROWS)
    const text = `before ${sb.render("prompt", { attrs, body })} after`
    const out = render(text)
    expect(refs(out)).toHaveLength(1)
    expect(out.some((s) => s.includes(" after"))).toBe(false)
  })

  it("does not label assistant examples or plain user text", () => {
    expect(refs(render(sb.render("prompt", { attrs, body: "example" }), "assistant"))).toEqual([])
    expect(refs(render("manual text &ste"))).toEqual([])
  })
})
