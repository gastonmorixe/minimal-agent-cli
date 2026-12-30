import { describe, expect, it } from "bun:test"
import { effectiveDisplayWidth } from "../../terminal/nerd-glyph-width.ts"
import { c } from "../style/ansi.ts"
import {
  appendFooterSuffix,
  type FooterPart,
  fitFooter,
  parseFooterParts,
} from "./footer-layout.ts"

it("keeps a protected row intact when adding a decoration with its own gap", () => {
  const row = fitFooter(layout, [], 20)
  expect(plain(appendFooterSuffix(row, "  界", 20))).toBe(`${pair}  界`)
  expect(appendFooterSuffix(row, "  界", 19)).toBe(row)
  expect(appendFooterSuffix(row, " bad\n", 40)).toBe(row)
  expect(appendFooterSuffix(row, "  \x1b[2J", 40)).toBe(row)
  expect(plain(appendFooterSuffix(row, ` ${c.dim("ok")}`, 19))).toBe(`${pair} ok`)
})

const identity = { sid: "deadbeef", name: "Jacob" }
const layout = { identity }
const pair = "deadbeef (Jacob)"
const parts: readonly FooterPart[] = [
  { role: "model", variants: ["model:high", "high"] },
  { role: "quota", variants: ["5h ░░░░░░░░ 21%", "5h ░░░░ 21%", "5h 21%"] },
  { role: "quota", variants: ["7d ░░░░░░░░ 8%", "7d ░░░░ 8%", "7d 8%"] },
  { role: "context", variants: ["1M ░░░░░░░░ 2% 24k", "1M ░░░░ 2% 24k", "ctx 24k"] },
]

function plain(text: string): string {
  return Bun.stripANSI(text)
}

describe("TUI-01: reserve the CLI identity before allocating footer cells", () => {
  it("paints immediately and keeps the same pair after delayed metrics arrive", () => {
    for (const cells of [80, 79, 40, 24, 17]) {
      const initial = fitFooter(layout, [], cells)
      expect(plain(initial)).toBe(pair)
      expect(initial).toContain(c.dim(identity.sid))
      expect(initial).toContain(c.cyan(identity.name))
      const updated = fitFooter(layout, parts, cells)
      expect(updated).toEndWith(initial)
      expect(Bun.stringWidth(updated)).toBeLessThanOrEqual(cells)
    }
    expect(plain(fitFooter(layout, parts, 17))).toBe(pair)
    expect(plain(fitFooter(layout, parts, 24))).toBe(`high    ${pair}`)
    expect(plain(fitFooter(layout, parts, 40))).toBe(`5h 21%  ctx 24k  high  ${pair}`)
  })

  it("keeps the model hint and numeric readings before effort, decorations and graphs", () => {
    const tag = "oai-6.3-astra"
    const metrics: FooterPart[] = [
      { role: "model", variants: [`${tag}:high`, `${tag}:hi`, tag] },
      { role: "quota", variants: ["7d ░░░░ 51%", "7d 51%"] },
      { role: "quota", variants: ["7d ░░░░ 0%", "7d 0%"] },
      { role: "context", variants: ["1.1M ░░░░ 54% 562.8k", "1.1M 54% 562.8k", "ctx 562.8k"] },
      { role: "extra", variants: ["off"] },
    ]
    const render = (cells: number) => plain(fitFooter(layout, metrics, cells, "tps"))
    const tight = `7d 51% 7d 0% ctx 562.8k ${tag}:hi ${pair}`
    expect(render(tight.length)).toBe(tight)
    expect(render(tight.length - 3)).toBe(tight.replace(":hi", ""))
    expect(render(`${tag} ${pair}`.length)).toBe(`${tag} ${pair}`)
    const full = tight.replace(":hi", ":high")
    expect(render(full.length)).toBe(full)
    const normal = `7d 51%  7d 0%  ctx 562.8k  ${tag}:high  ${pair}`
    expect(render(normal.length)).toBe(normal)
  })

  it("never upgrades a graph over a missing or reduced model, including legacy variants", () => {
    const quota = { role: "quota", variants: ["5h ░░░░ 21%", "5h 21%"] } as const
    const metrics = [quota, parts[0]!]
    for (let cells = 1; cells <= 60; cells++) {
      const row = plain(fitFooter(layout, metrics, cells))
      if (row.includes("░")) expect(row).toContain("model:high")
    }
    const long = { role: "model", variants: ["a very long model label"] } as const
    const graph = `5h ░░░░ 21%  ${pair}`
    expect(plain(fitFooter(layout, [quota, long], graph.length))).not.toContain("░")
    const omitted = { identity, segments: ["quota", "sid"] }
    expect(plain(fitFooter(omitted, [quota, long], graph.length))).toBe(graph)
  })

  it("keeps the wide style, then tightens gaps before reducing detail", () => {
    const wide = ["5h ░░░░░░░░ 21%", "7d ░░░░░░░░ 8%", "1M ░░░░░░░░ 2% 24k", "model:high", pair]
    for (const gap of [4, 2]) {
      const line = wide.join(" ".repeat(gap))
      expect(plain(fitFooter(layout, parts, Bun.stringWidth(line)))).toBe(line)
    }
  })

  it("gives context and windows space before graphs and balances upgrades", () => {
    const windows: FooterPart[] = Array.from({ length: 20 }, (_, i) => ({
      role: "quota",
      variants: [`${i}h ░░░░░░░░ 1%`, `${i}h ░░░░ 1%`, `${i}h 1%`],
    }))
    const metrics = [...windows, { role: "context", variants: ["ctx 24k"] } as const]
    const line = plain(fitFooter(layout, metrics, 79))
    expect(line).toContain("ctx 24k")
    expect(line).toContain("6h 1%")
    expect(line).not.toContain("░")
    const short = `0h ░░░░ 1%  1h ░░░░ 1%  ${pair}`
    expect(plain(fitFooter(layout, windows.slice(0, 2), short.length))).toBe(short)
  })

  it("compacts punctuation, then marks whole grapheme prefixes and partial IDs", () => {
    const name = "e\u0301界AB"
    const at = (cells: number) => plain(fitFooter({ identity: { ...identity, name } }, [], cells))
    expect(at(16)).toBe(`deadbeef (${name})`)
    expect(at(14)).toBe(`deadbeef ${name}`)
    expect(at(13)).toBe("deadbeef e\u0301界…")
    expect(at(12)).toBe("deadbeef e\u0301…")
    expect(at(10)).toBe("deadbeef")
    expect(at(8)).toBe("deadbeef")
    expect(at(7)).toBe("deadbe…")
    expect(at(1)).toBe("…")
    for (const cells of [0, -1, Number.NaN]) expect(at(cells)).toBe("")
    expect(plain(fitFooter({ identity: { sid: "abc" } }, [], 3))).toBe("abc")
    expect(fitFooter({ identity: { sid: "", name } }, [], 80)).toBe("")
  })

  it("honors explicit omissions, custom order and typo fallback", () => {
    const render = (segments: string[]) => plain(fitFooter({ identity, segments }, parts, 120))
    expect(render(["sid", "bad", "model", "sid"])).toBe(`${pair}    model:high`)
    expect(render(["model"])).toBe("model:high")
    expect(render(["typo"])).toBe(render([]))
    expect(render([])).toBe(plain(fitFooter(layout, parts, 120)))
    expect(fitFooter({ identity, segments: ["context"] }, [], 120)).toBe("")
  })

  it("adds extra and tail only in spare cells, with the tail last", () => {
    const extra = [{ role: "extra", variants: ["overage off"] }] as const
    expect(plain(fitFooter(layout, extra, 80, "tps"))).toBe(`overage off    ${pair}  tps`)
    expect(plain(fitFooter(layout, extra, 21, "tps"))).toBe(`${pair}  tps`)
    expect(plain(fitFooter(layout, extra, 20, "tps"))).toBe(pair)
    expect(plain(fitFooter(layout, parts, 40, "tps"))).toBe(plain(fitFooter(layout, parts, 40)))
  })

  it("does not overflow on resize with wide text and formatted metrics", () => {
    const metrics = [...parts, { role: "quota", variants: [c.bold("界 5%")] } as const]
    const name = "e\u0301界\u{1f469}\u200d\u{1f4bb}ABCDE"
    for (let cells = 0; cells <= 128; cells++) {
      const line = fitFooter({ identity: { ...identity, name } }, metrics, cells, c.dim("tps"))
      expect(Bun.stringWidth(plain(line))).toBeLessThanOrEqual(cells)
      expect(effectiveDisplayWidth(line)).toBeLessThanOrEqual(cells)
      expect(plain(line)).not.toMatch(/\u{1f469}(?!\u200d\u{1f4bb})/u)
    }
  })
})

describe("parseFooterParts", () => {
  it("copies valid entries and rejects identity, malformed and excessive data", () => {
    const valid = { role: "context", variants: [c.bold("ctx 24k")] } satisfies FooterPart
    const parsed = parseFooterParts([
      null,
      { role: "sid", variants: ["wrong"] },
      { role: "identity", variants: ["wrong"] },
      { role: "extra", variants: [] },
      { role: "model", variants: "model" },
      { role: "model", variants: [false] },
      { role: "quota", variants: ["  "] },
      { role: "quota", variants: ["x".repeat(10_000)] },
      valid,
    ])
    expect(parsed).toEqual([valid])
    expect(Object.isFrozen(parsed[0])).toBe(true)
    expect(Object.isFrozen(parsed[0]?.variants)).toBe(true)
    expect(parseFooterParts([...parsed])[0]).toBe(parsed[0])
    valid.variants[0] = "changed"
    expect(parsed[0]?.variants).toEqual([c.bold("ctx 24k")])
    expect(parseFooterParts(Array(1000).fill(valid)).length).toBeLessThanOrEqual(64)
    const many = { role: "quota", variants: Array(1000).fill("5h 1%") }
    expect(parseFooterParts([many])[0]?.variants.length ?? 0).toBeLessThanOrEqual(16)
  })

  it("survives non-arrays, revoked proxies and throwing properties", () => {
    const { proxy, revoke } = Proxy.revocable([], {})
    revoke()
    for (const value of [null, undefined, false, {}, proxy])
      expect(parseFooterParts(value)).toEqual([])
    const hostile = {
      get role() {
        throw new Error("hostile getter")
      },
    }
    expect(parseFooterParts([hostile, ...parts])).toEqual(parts)
  })

  it("rejects terminal commands and line breaks even on direct calls", () => {
    for (const bad of [
      "\n",
      "\r",
      "\t",
      "\x1b[A",
      "\x9b2J",
      "\x1b]0;title\x07",
      "\u2028",
      "\u202e",
    ]) {
      const unsafe = [{ role: "model", variants: [`bad${bad}text`] }] as const
      expect(parseFooterParts(unsafe)).toEqual([])
      expect(fitFooter(layout, unsafe, 120, `bad${bad}tail`)).toBe(fitFooter(layout, [], 120))
    }
    for (const code of ["8", "7", "8;31", "1"]) {
      const open = [{ role: "quota", variants: [`\x1b[${code}mhidden`] }] as const
      const rendered = fitFooter(layout, open, 80)
      expect(rendered).toEndWith(`hidden\x1b[0m    ${fitFooter(layout, [], 80)}`)
    }
    const dirty = { sid: "deadbeef", name: "Jacob\x1b[2J" }
    expect(fitFooter({ identity: dirty }, [], 80)).not.toContain("\x1b[2J")
  })
})
