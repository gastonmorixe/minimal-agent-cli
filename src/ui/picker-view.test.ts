import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { ANSI_CODES, bgRgb, ansiStyle as c } from "../terminal-kit/ansi.ts"
import {
  type PickerView,
  pickerConfirmationBlocked,
  renderPickerView,
  sanitizePickerText,
} from "./picker-view.ts"

const commands: PickerView = {
  title: "Commands",
  rows: Array.from({ length: 12 }, (_, index) => ({
    id: String(index),
    label: `/run${index}`,
    hint: "Start a task",
  })),
  selected: 10,
  maxRows: 5,
  actions: [
    { key: "Enter", verb: "run" },
    { key: "Esc", verb: "close" },
    { key: "Tab", verb: "insert" },
  ],
}

function plain(view: PickerView, columns: number, rows: number): string[] {
  return renderPickerView(view, columns, rows).map((line) => stripAnsi(line).trimEnd())
}

describe("shared picker view", () => {
  const saved = { NO_COLOR: process.env.NO_COLOR, TERM: process.env.TERM }
  beforeEach(() => {
    delete process.env.NO_COLOR
    process.env.TERM = "xterm-256color"
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  test("uses queue colors, a padded band, and no blank or divider rows", () => {
    const lines = renderPickerView(commands, 48, 10)
    expect(lines).toHaveLength(7)
    expect(lines[0]).toContain(c.violet("Commands"))
    expect(stripAnsi(lines[0])).toContain("11/12")
    expect(lines[1]).toStartWith(c.dim("┊"))
    expect(lines[4]).toStartWith(bgRgb(55, 45, 85) + c.violet("▌"))
    expect(lines[4]).toContain(c.boldBrightWhite("/run10"))
    expect(lines[4]).toEndWith(ANSI_CODES.BG_RESET)
    expect(displayWidth(lines[4])).toBe(47)
    expect(lines[6]).toContain(`${c.violet("Enter")} ${c.dim("run")}`)
  })

  test("keeps the authoritative target in a stable height window after resize", () => {
    for (const columns of [2, 3, 6, 12, 20, 40, 96]) {
      for (const rows of [0, 1, 2, 3, 4, 8]) {
        for (const selected of [0, 1, 6, 10, 11]) {
          const lines = plain({ ...commands, selected }, columns, rows)
          expect(lines).toHaveLength(Math.min(rows, 7))
          for (const line of lines) expect(displayWidth(line)).toBeLessThan(columns)
          if (rows === 0) continue
          const focus = lines.filter((line) => line.startsWith("▌"))
          expect(focus).toHaveLength(1)
          if (columns >= 12) expect(focus[0]).toContain(`/run${selected}`)
          if (rows >= 2 && columns >= 12) expect(lines.at(-1)).toContain("Enter run")
        }
      }
    }
    expect(renderPickerView(commands, 1, 5)).toEqual([])
  })

  test("drops hints before labels and fits complete action pairs", () => {
    expect(plain(commands, 9, 2)).toEqual(["▌ /run10", "Enter"])
    expect(plain(commands, 20, 2)[1]).toContain("Enter run")
    expect(plain(commands, 20, 2)[1]).not.toContain("Esc clo")
    expect(plain(commands, 26, 2)[1]).toContain("Esc close")
  })

  test("keeps the primary action and escape ahead of movement on a narrow phone", () => {
    const actions = [{ key: "↑↓", verb: "select" }, ...commands.actions]
    expect(plain({ ...commands, actions }, 25, 2)[1]).toContain("Enter run · Esc close")
  })

  test("does not select a different row for disabled, missing or empty focus", () => {
    const rows = [
      { id: "a", label: "same" },
      { id: "b", label: "same", disabled: true },
    ]
    const view = { ...commands, selected: 1, rows }
    const lines = plain(view, 40, 5)
    expect(lines[2]).toContain("▌ same")
    expect(lines[2]).toContain("unavailable")
    expect(lines.at(-1)).not.toContain("Enter")
    expect(lines.at(-1)).toContain("Esc close")
    expect(plain({ ...view, selected: -1 }, 40, 5).join("")).not.toContain("▌")
    const empty = { ...view, rows: [], empty: "No matches" }
    expect(plain(empty, 40, 1)).toEqual(["No matches"])
    expect(plain(empty, 40, 2)[1]).not.toContain("Enter")
  })

  test("does not repeat plugin availability text or hide the disabled label", () => {
    const rows = [{ id: "a", label: "/review", disabled: true, hint: "Unavailable" }]
    const view = { ...commands, rows, selected: 0 }
    expect(plain(view, 50, 1)[0].match(/unavailable/gi)).toHaveLength(1)
    expect(plain(view, 20, 1)[0]).toContain("/review")
  })

  test("uses a plain focus marker when terminal color is off", () => {
    process.env.NO_COLOR = "1"
    const lines = renderPickerView(commands, 40, 4)
    expect(lines.join("")).not.toContain("\x1b")
    expect(lines.some((line) => line.startsWith("> /run10"))).toBe(true)
    expect(lines.at(-1)).toContain("Enter run")
    delete process.env.NO_COLOR
    process.env.TERM = "dumb"
    expect(renderPickerView(commands, 40, 4)).toEqual(lines)
  })

  test("cleans all display fields without changing source data", () => {
    const dirty = "\x1b]52;c;secret\x07\x1b[31mA\r\n\tB\u009b2J\u202e\u2028C\x1b[0m"
    expect(sanitizePickerText(dirty)).toBe("A B C")
    const view = {
      title: dirty,
      rows: [{ id: "internal", label: dirty, hint: dirty }],
      selected: 0,
      footer: dirty,
      actions: [{ key: dirty, verb: dirty }],
    }
    const lines = plain(view, 64, 4)
    expect(lines.join(" ").match(/A B C/g)).toHaveLength(6)
    expect(lines.join(" ")).not.toMatch(/secret|internal|[\r\n\t\u202e\u2028]/u)
    expect(view.rows[0].label).toBe(dirty)
  })

  test("cuts only between graphemes and reads only the visible window", () => {
    const joined = "\u{1f469}\u200d\u{1f4bb}"
    const rows = [
      { id: "visible", label: `e\u0301界${joined}end` },
      {
        id: "hidden",
        get label(): string {
          throw new Error("offscreen")
        },
      },
    ]
    const view = { ...commands, rows, selected: 0 }
    expect(plain(view, 9, 1)).toEqual(["▌ e\u0301界…"])
    expect(plain(view, 11, 1)).toEqual([`▌ e\u0301界${joined}…`])
  })

  test("blocks confirmation until both the warning and selected label fit", () => {
    const view = {
      ...commands,
      rows: [{ id: "send", label: "Rewind and send", confirm: true }],
      selected: 0,
      footer: "Drops later messages",
      actions: [{ key: "Enter", verb: "send" }],
    }
    expect(pickerConfirmationBlocked(view, 21, 1)).toBe(true)
    expect(pickerConfirmationBlocked(view, 20, 2)).toBe(true)
    expect(pickerConfirmationBlocked(view, 20, 3)).toBe(false)
    const phone = { ...view, footer: "Drops later chat and queue. Files stay." }
    expect(plain(phone, 30, 4).slice(1, 3).join(" ")).toBe(phone.footer)
    expect(pickerConfirmationBlocked(phone, 30, 3)).toBe(false)
    expect(pickerConfirmationBlocked({ ...view, footer: "Drops" }, 17, 3)).toBe(true)
    expect(pickerConfirmationBlocked(view, 21, 2)).toBe(false)
    expect(pickerConfirmationBlocked(commands, 5, 1)).toBe(false)
    expect(plain(view, 40, 1)[0]).toContain("Resize to confirm")
    expect(plain(view, 20, 3).join(" ")).not.toContain("Enter send")
    expect(plain(view, 21, 2)).toEqual(["▌ Rewind and send", view.footer])
    expect(plain(view, 21, 3)[2]).toContain("Enter send")
  })
})
