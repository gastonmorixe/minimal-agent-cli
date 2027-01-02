import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import {
  _resetNerdGlyphCellsForTest,
  setNerdGlyphCells,
  effectiveDisplayWidth as width,
} from "../terminal/nerd-glyph-width.ts"
import { ANSI_CODES, bgRgb, ansiStyle as c } from "../terminal-kit/ansi.ts"
import type { RewindPanelView, RewindRow, StripRow } from "./rewind-panel-types.ts"
import { renderRewindPanel, rewindEnterBlocked } from "./rewind-panel-view.ts"

const WARN = "⚠ context goes up: 52% to about 71%"

function prompt(number: number, text = `prompt number ${number}`): RewindRow {
  return { kind: "prompt", id: `p${number}`, number, time: "10:15", parts: [{ text }], tools: 2 }
}
const row = (texts: string[], extra: Partial<StripRow> = {}): StripRow => ({
  label: "Goes away",
  parts: texts.map((text) => ({ text })),
  cut: "parts",
  ...extra,
})
function view(extra: Partial<RewindPanelView> = {}): RewindPanelView {
  return {
    title: { text: "Rewind · 3/9", tone: "normal" },
    rows: [5, 4, 3, 2, 1].map((number) => prompt(number)),
    selected: 2,
    strip: [row(["3 later prompts", "4 replies"])],
    keyRow: {
      pairs: [
        { key: "Enter", verb: "edit" },
        { key: "Esc", verb: "close" },
      ],
    },
    ...extra,
  }
}
const plain = (value: RewindPanelView, columns = 120, rows = 40): string[] =>
  renderRewindPanel(value, columns, rows).map((line) => stripAnsi(line).trimEnd())
/** The numbers of the prompt rows on the screen. */
const shown = (value: RewindPanelView, rows = 40): number[] =>
  plain(value, 120, rows)
    .map((line) => /^[┊▌]\s+(\d+) {2}10:15/u.exec(line)?.[1])
    .filter((number) => number !== undefined)
    .map(Number)

const saved = { NO_COLOR: process.env.NO_COLOR, TERM: process.env.TERM }
beforeEach(() => {
  delete process.env.NO_COLOR
  process.env.TERM = "xterm-256color"
})
afterEach(() => {
  _resetNerdGlyphCellsForTest()
  for (const [key, old] of Object.entries(saved)) {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  }
})

describe("the list window", () => {
  const numbers = Array.from({ length: 20 }, (_, index) => 20 - index)
  const long = (selected: number) => view({ rows: numbers.map((n) => prompt(n)), selected })

  test("keeps 1 row of context above and below the selection", () => {
    for (const rows of [40, 15]) {
      const size = rows < 20 ? 3 : 5
      for (let selected = 0; selected < numbers.length; selected++) {
        const window = shown(long(selected), rows)
        expect(window).toHaveLength(size)
        expect(window).toContain(numbers[selected])
        if (selected > 0) expect(window).toContain(numbers[selected - 1])
        if (selected < numbers.length - 1) expect(window).toContain(numbers[selected + 1])
      }
    }
  })

  test("starts at the top, and scrolls only as far as necessary", () => {
    expect(shown(long(3))).toEqual([20, 19, 18, 17, 16])
    expect(shown(long(4))).toEqual([19, 18, 17, 16, 15])
    expect(shown(long(19))).toEqual([5, 4, 3, 2, 1])
  })

  test("marks the selected row and no other", () => {
    const marked = plain(long(10)).filter((line) => line.startsWith("▌"))
    expect(marked).toHaveLength(1)
    expect(marked[0]).toContain("prompt number 10")
  })
})

describe("list rows", () => {
  const one = (value: RewindRow, columns = 120) =>
    plain(view({ rows: [value], selected: undefined }), columns)[1]

  test("tells 1 tool, and leaves out a count that is absent or zero", () => {
    expect(one({ ...prompt(1), tools: 1 } as RewindRow)).toEndWith("   1 tool")
    expect(one({ ...prompt(1), tools: undefined, plus: 0 } as RewindRow)).toBe(
      "┊   1  10:15  prompt number 1",
    )
  })

  test("under 60 columns the time and the tool count go, and edited stays", () => {
    const narrow = one({ ...prompt(1), plus: 3 } as RewindRow, 50)
    expect(narrow).not.toContain("10:15")
    expect(narrow).not.toContain("tool")
    expect(narrow).toEndWith("  +3")
    expect(one({ ...prompt(1), edited: true } as RewindRow, 50)).toEndWith("  edited")
  })

  test("the older group has no number and no time", () => {
    const older: RewindRow = { kind: "older", count: 2, text: "2 older removed chats" }
    expect(one(older)).toBe(`┊${" ".repeat(13)}2 older removed chats`)
  })

  test("a message starts at column 2", () => {
    const text = 'No prompt has "xyz". Backspace to change the filter.'
    expect(one({ kind: "message", text })).toBe(`┊ ${text}`)
  })

  test("a removed chat drops whole parts, never the first", () => {
    const text = "removed chat · your try of 11:20 · 1 prompt · 1 reply"
    const removed: RewindRow = { kind: "removed", id: "b", time: "11:34", text }
    expect(one(removed, 50)).toBe("┊   ↶  removed chat · your try of 11:20")
    expect(one(removed, 30)).toBe("┊   ↶  removed chat")
  })
})

describe("strip rows", () => {
  const first = (strip: StripRow, columns = 120) => plain(view({ strip: [strip] }), columns)[6]

  test("drops tool calls first, then parts from the right", () => {
    const loss = row(["3 later prompts", "4 replies", "61 tool calls", "2 not typed"])
    expect(first(loss, 80)).toBe(
      "┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed",
    )
    expect(first(loss, 60)).toBe("┊ Goes away  3 later prompts · 4 replies · 2 not typed")
    expect(first(loss, 50)).toBe("┊ Goes away  3 later prompts · 4 replies")
  })

  test("never drops or cuts a keep part while another part can go", () => {
    const loss: StripRow = {
      label: "Goes away",
      parts: [{ text: "18 prompts" }, { text: "19 replies" }, { text: WARN, keep: true }],
      cut: "parts",
    }
    expect(first(loss, 50)).toBe(`┊ Goes away  ${WARN}`)
  })

  test("an empty label keeps column 13, and a row with no label starts at column 2", () => {
    expect(first({ label: "", parts: [{ text: "no Bash command" }], cut: "parts" })).toBe(
      `┊${" ".repeat(12)}no Bash command`,
    )
    expect(first({ parts: [{ text: "⚠ Look", tone: "gold" }], cut: "parts" })).toBe("┊ ⚠ Look")
    expect(first({ parts: [{ text: "A line" }], cut: "ellipsis" })).toBe("┊ A line")
    expect(first({ parts: [], cut: "parts" })).toBe("┊")
  })

  test("a view of 5 strip rows fits a short terminal and keeps the warning", () => {
    const rows = ["a", "b", "c", "d"].map((text) => row([text]))
    const warning: StripRow = { parts: [{ text: "⚠ Look", tone: "gold" }], cut: "ellipsis" }
    const texts = (strip: StripRow[]) => plain(view({ strip }), 80, 15).slice(4, 8)
    expect(texts([...rows, row(["e"])]).map((line) => line.at(-1))).toEqual(["a", "b", "c", "d"])
    expect(texts([...rows, warning]).map((line) => line.at(-1))).toEqual(["a", "b", "c", "k"])
  })
})

describe("title and key row", () => {
  const key = (keyRow: RewindPanelView["keyRow"], columns: number) =>
    plain(view({ keyRow }), columns).at(-1)

  test("a pair goes away whole, from the right, with Enter and Esc first", () => {
    const pairs = [
      { key: "↑↓", verb: "select" },
      { key: "Esc", verb: "close" },
      { key: "Enter", verb: "edit" },
    ]
    expect(key({ pairs }, 80)).toBe("╰ Enter edit · Esc close · ↑↓ select")
    expect(key({ pairs }, 37)).toBe("╰ Enter edit · Esc close · ↑↓ select")
    expect(key({ pairs }, 36)).toBe("╰ Enter edit · Esc close")
    expect(key({ pairs }, 20)).toBe("╰ Enter edit")
    expect(key({ pairs }, 10)).toBe("╰ Enter")
  })

  test("a question gives way to its pairs", () => {
    const keyRow = {
      question: "⚠ Stop the running turn?",
      pairs: [
        { key: "Enter", verb: "stop, rewind and send" },
        { key: "Esc", verb: "back" },
      ],
    }
    expect(key(keyRow, 80)).toBe(
      "╰ ⚠ Stop the running turn? Enter stop, rewind and send · Esc back",
    )
    expect(key(keyRow, 50)).toBe("╰ ⚠ Stop … Enter stop, rewind and send · Esc back")
    expect(key(keyRow, 44)).toBe("╰ Enter stop, rewind and send · Esc back")
  })

  test("the busy text takes the place of the pairs", () => {
    const keyRow = { busy: "● Stopping the turn…", pairs: [{ key: "Enter", verb: "send" }] }
    expect(key(keyRow, 80)).toBe("╰ ● Stopping the turn…")
  })

  test("a short tail goes away whole, and a long tail is cut", () => {
    const title = (tail: string, columns: number) =>
      plain(view({ title: { text: "Rewind · 3/9", tone: "normal", tail } }), columns)[0]
    expect(title("edited", 40)).toBe("Rewind · 3/9 · edited")
    expect(title("edited", 21)).toBe("Rewind · 3/9")
    expect(title("a prompt that is much too long", 40)).toBe(
      "Rewind · 3/9 · a prompt that is much t…",
    )
  })
})

describe("colors", () => {
  test("the selected row has the violet mark and the band over the full row", () => {
    const line = renderRewindPanel(view(), 120, 40)[3]
    expect(line).toStartWith(bgRgb(55, 45, 85) + c.violet("▌"))
    expect(line).toContain(c.boldBrightWhite("prompt number 3"))
    expect(line).toEndWith(ANSI_CODES.BG_RESET)
    expect(width(line)).toBe(100)
  })

  test("the title, the chips and the marks use the tokens of the theme", () => {
    const parts = [
      { text: "[Image 1]", tone: "chip" as const },
      { text: " and " },
      { text: "[Image 2]", tone: "chipLost" as const },
    ]
    const drawn = renderRewindPanel(
      view({
        title: { text: "↶ Rewind to prompt 3 of 9 · ● turn running · edited", tone: "normal" },
        rows: [{ ...prompt(3), parts, edited: true } as RewindRow],
        selected: undefined,
        strip: [
          {
            label: "first",
            labelTone: "dim",
            parts: [
              { text: "● A4 runs", tone: "sky" },
              { text: "⚠ up", tone: "gold" },
            ],
            cut: "parts",
          },
        ],
      }),
      120,
      40,
    )
    expect(drawn[0]).toStartWith(c.bold(c.violet("↶ Rewind")) + c.dim(" to prompt 3 of 9"))
    expect(drawn[0]).toContain(c.sky("●") + c.dim(" turn running"))
    expect(drawn[0]).toEndWith(c.gold("edited"))
    expect(drawn[1]).toContain(`${c.violet("[Image 1]")} and ${c.gold("[Image 2]")}`)
    expect(drawn[1]).toContain(c.gold("   edited"))
    expect(drawn[6]).toBe(
      `${c.dim("┊")} ${c.dim("first      ")}${c.sky("●")} A4 runs${c.dim(" · ")}${c.gold("⚠ up")}`,
    )
  })

  test("an error title is red and a warning title is gold", () => {
    const title = (tone: "error" | "warn") =>
      renderRewindPanel(view({ title: { text: "✘ Not rewound.", tone } }), 120, 40)[0]
    expect(title("error")).toBe(c.red("✘ Not rewound."))
    expect(title("warn")).toBe(c.gold("✘ Not rewound."))
  })

  test("with color off the rows are plain text", () => {
    process.env.NO_COLOR = "1"
    const drawn = renderRewindPanel(view(), 120, 40)
    expect(drawn.join("\n")).not.toContain("\x1b")
    expect(drawn[3]).toStartWith(">   3  10:15  prompt number 3")
    expect(drawn[1]).toStartWith("    5  10:15  prompt number 5")
    expect(drawn.at(-1)).toBe("Enter edit  Esc close")
    expect(drawn.join("\n")).not.toMatch(/[┊╰▌]/u)
  })
})

describe("width and dirty text", () => {
  test("no row is wider than columns - 1, for each glyph width", () => {
    const glyph = "\u{F1064}"
    const dirty = `${glyph} 日本語 👩‍💻 \x1b[31mred\x1b[0m \u202Eabc\nnext ${"x".repeat(200)}`
    const rows: RewindRow[] = [
      prompt(1234, dirty),
      { kind: "removed", id: "a", time: "11:20", text: dirty },
      { kind: "other", id: "b", time: "11:20", origin: "agent", text: dirty },
      { kind: "action", id: "c", label: dirty, hint: dirty },
      { kind: "message", text: dirty },
    ]
    for (const cells of [1, 2] as const) {
      setNerdGlyphCells(cells)
      for (let columns = 0; columns <= 130; columns++) {
        for (let selected = 0; selected < rows.length; selected++) {
          const drawn = renderRewindPanel(
            view({
              title: { text: dirty, tone: "normal", tail: dirty },
              rows,
              selected,
              strip: [row([dirty]), row([dirty], { cut: "ellipsis" })],
              keyRow: { question: dirty, pairs: [{ key: "Enter", verb: "edit" }] },
            }),
            columns,
            24,
          )
          expect(drawn).toHaveLength(columns < 2 ? 0 : 12)
          for (const line of drawn) expect(width(line)).toBeLessThanOrEqual(columns - 1)
        }
      }
    }
  })

  test("removes terminal and bidi controls and line breaks", () => {
    const drawn = renderRewindPanel(view({ rows: [prompt(1, "a\x1b[2Jb\u202Ec\nd")] }), 120, 40)
    expect(stripAnsi(drawn[1])).toContain("abc d")
    expect(drawn.join("")).not.toContain("\x1b[2J")
  })
})

describe("rewindEnterBlocked", () => {
  const loss = (guardsEnter: boolean) =>
    view({ guardsEnter, strip: [row(["3 later prompts", "4 replies"])] })

  test("blocks only when row 1 is cut inside a part", () => {
    expect(rewindEnterBlocked(loss(true), 120, 40)).toBe(false)
    // One whole part went away, and the row still says the truth.
    expect(rewindEnterBlocked(loss(true), 30, 40)).toBe(false)
    expect(rewindEnterBlocked(loss(true), 29, 40)).toBe(false)
    expect(rewindEnterBlocked(loss(true), 28, 40)).toBe(true)
    expect(rewindEnterBlocked(loss(true), 0, 40)).toBe(true)
  })

  test("agrees with the row that is drawn", () => {
    for (let columns = 2; columns < 60; columns++) {
      const cut = plain(loss(true), columns)[6].endsWith("…")
      expect(rewindEnterBlocked(loss(true), columns, 40)).toBe(cut)
    }
  })

  test("does nothing for a view with no guard", () => {
    expect(rewindEnterBlocked(loss(false), 10, 40)).toBe(false)
  })
})
