import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { FakeTerminal } from "../test-utils/fake-terminal.ts"
import { Compositor } from "./compositor.ts"
import { Formatter } from "./formatter/formatter.ts"

const binary =
  process.env.MDSTREAM ?? Bun.which("mdstream") ?? `${homedir()}/.minimal-agent/bin/mdstream`

// Model mdstream 0.3.11 for ASCII input with one bold span. It previews each
// character, so pipe buffering cannot merge redraws. A line whose preview is
// already the final text gets LF only, with no erase.
const fixture = String.raw`
  const width = Number(process.env.COLUMNS)
  const erase = "\r\x1b[K"
  let line = ""
  let preview = ""
  let output = "\n"
  const commit = () => {
    const styled = line.replace(/\*\*(.+?)\*\*/, "\x1b[1m$1\x1b[22m")
    output += preview === styled ? "\n" : erase + styled + "\n"
    line = preview = ""
  }
  for await (const chunk of Bun.stdin.stream()) {
    for (const ch of new TextDecoder().decode(chunk)) {
      if (ch === "\n") {
        commit()
        continue
      }
      line += ch
      preview = line.length > width ? "\x1b[2m…\x1b[0m" + line.slice(1 - width) : line
      output += line.length > width ? erase + preview : ch
    }
    process.stdout.write(output)
    output = ""
  }
  if (line) commit()
  process.stdout.write(output)
`

// FakeTerminal cannot resize or reflow, so it has the final width from the
// start. Keep each row of `before` within 72 cells: then a real terminal has
// nothing to reflow either. These tests do not cover reflow of wider rows.
async function render(cmd: string[], initial: number, raw: string, before = "") {
  const term = new FakeTerminal({ cols: 72, rows: 12, scrollbackLimit: 200 })
  const visible = Promise.withResolvers<void>()
  const output = {
    columns: initial,
    rows: 12,
    isTTY: true,
    write(s: string) {
      term.feed(s)
      if (term.fullText().trim() === before) visible.resolve()
      return true
    },
  }
  const c = new Compositor({ output })
  c.mount()
  const decoder = new TextDecoder()
  const f = new Formatter(cmd, {
    get columns() {
      return output.columns
    },
    rows: output.rows,
    write(s: string | Uint8Array) {
      c.writeStream(typeof s === "string" ? s : decoder.decode(s, { stream: true }))
      return true
    },
  })
  f.start()
  if (before) {
    f.write(before)
    await visible.promise
  }
  output.columns = 72
  c.notifyResize()
  c.setLiveArea([], { row: 0, col: 0 })
  f.write(raw)
  await f.end()
  c.flushStream()
  c.unmount()
  return term.fullText().trim()
}

const digits = "0123456789abcdef".repeat(10)
const wrap72 = (line: string) => line.replace(/.{72}(?=.)/g, "$&\n")

function previewTests(cmd: string[]) {
  for (const [initial, cells] of [
    [72, 73],
    [144, 72],
    [144, 73],
  ] as const) {
    test(`${cells}-cell preview after ${initial} -> 72 columns`, async () => {
      const raw = "**Bottom line:** ".padEnd(cells, "x")
      expect(await render(cmd, initial, raw)).toBe(raw.replaceAll("**", ""))
    })
  }

  test("only the final formatted copy remains after ellipsis redraws at 144 -> 72 columns", async () => {
    const text = await render(cmd, 144, `**Bottom line:** ${digits}`)
    expect(text).toBe(wrap72(`Bottom line: ${digits}`))
  })

  // mdstream does not send this line again, so a dropped preview loses text.
  test("plain 100-cell line committed with LF only appears once at 144 -> 72 columns", async () => {
    const line = digits.slice(0, 100)
    expect(await render(cmd, 144, `${line}\n`)).toBe(`${line.slice(0, 72)}\n${line.slice(72)}`)
  })

  test("marker and final text survive a 144 -> 72 shrink during a visible preview", async () => {
    const before = `Earlier marker\n\n**Bottom line:** ${digits.slice(0, 40)}`
    const text = await render(cmd, 144, digits.slice(40, 100), before)
    expect(text).toBe(`Earlier marker\n\n${wrap72(`Bottom line: ${digits.slice(0, 100)}`)}`)
  })
}

// Formatter selects its mdstream handling by executable name.
function mdstreamLink(executable: string) {
  const dir = mkdtempSync(join(tmpdir(), "resize-preview-"))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "mdstream")
  symlinkSync(resolve(executable), path)
  return path
}

describe("mdstream fixture", () => previewTests([mdstreamLink(process.execPath), "-e", fixture]))
describe.skipIf(!existsSync(binary))("mdstream", () => previewTests([mdstreamLink(binary)]))
