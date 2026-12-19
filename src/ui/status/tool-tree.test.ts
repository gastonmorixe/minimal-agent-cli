/**
 * The live tool tree: frames as strings with a fake clock.
 */

import { describe, expect, it } from "bun:test"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import { TOOL_PRESENTATION } from "../../plugins-ui/tool-presentation.ts"
import { effectiveDisplayWidth } from "../../terminal/nerd-glyph-width.ts"
import { ToolCallTracker } from "./tool-calls.ts"
import {
  BLINK_FRAME_MS,
  blinkDot,
  cutMiddle,
  formatToolLimit,
  formatToolTime,
  renderToolTree,
  shortTarget,
  shortUrl,
} from "./tool-tree.ts"

const T0 = 1_000_000_000_000 // an even second, so phase 0 shows `●`
const CWD = "/work/proj"

interface Frame {
  tracker: ToolCallTracker
  clock: { now: number }
  start(id: string, name: string, input?: Record<string, unknown>, concurrent?: boolean): void
  render(opts?: { columns?: number; rows?: number; paused?: boolean }): string[]
  plain(opts?: { columns?: number; rows?: number; paused?: boolean }): string[]
}

function harness(cap?: number): Frame {
  const clock = { now: T0 }
  const tracker = new ToolCallTracker({ now: () => clock.now })
  tracker.setConcurrencyCap(cap)
  const render: Frame["render"] = (opts = {}) =>
    renderToolTree({
      snapshot: tracker.snapshot(),
      now: clock.now,
      columns: opts.columns ?? 100,
      rows: opts.rows ?? 50,
      ...(opts.paused ? { paused: true } : {}),
      presentation: TOOL_PRESENTATION,
      cwd: CWD,
    })
  return {
    tracker,
    clock,
    start: (id, name, input = {}, concurrent = true) => {
      tracker.queue(id, name, input)
      tracker.start(id, name, input, concurrent)
    },
    render,
    plain: (opts) => render(opts).map(stripAnsi),
  }
}

describe("live tool retries", () => {
  const retry = { phase: "retrying", reason: "rate_limit", retry: 2, retryAt: T0 + 2100 } as const

  it("counts down a serial call on the frame clock and restores its elapsed time", () => {
    const f = harness()
    f.start("a", "WebSearch", { query: "a long query ".repeat(10) }, false)
    const revision = f.tracker.revision
    f.tracker.progress("a", retry)
    expect(f.tracker.revision).toBeGreaterThan(revision)
    const row = f.plain({ columns: 56 })[0] ?? ""
    expect(row).toContain("WebSearch")
    expect(row).toContain("rate limit · retry 2 in 3s")
    expect(displayWidth(row)).toBeLessThan(56)
    f.clock.now += 2000
    expect(f.plain()[0]).toContain("retry 2 in 1s")
    f.clock.now += 2000
    expect(f.plain()[0]).toContain("retry 2 in 0s")
    f.tracker.progress("a", { phase: "running" })
    expect(f.plain()[0]).not.toContain("retry")
    expect(f.plain()[0]).toEndWith(" · 4s")
  })

  it("keeps retries on their own calls, including in the short form", () => {
    const f = harness()
    f.start("a", "WebSearch", { query: "first" })
    f.start("b", "WebSearch", { query: "second" })
    f.tracker.progress("a", { ...retry, reason: "network" })
    f.tracker.progress("b", { ...retry, reason: "outage", retry: 1, retryAt: T0 + 5000 })
    expect(f.plain()[1]).toMatch(/first +network · retry 2 in 3s/)
    expect(f.plain()[2]).toMatch(/second +outage · retry 1 in 5s/)
    expect(f.plain({ rows: 4 }).join(" ")).toContain("second outage · retry 1 in 5s")
    f.tracker.progress("a", { phase: "running" })
    expect(f.plain()[1]).not.toContain("retry")
    expect(f.plain()[2]).toContain("retry 1 in 5s")
    f.tracker.end("b")
    f.tracker.progress("b", retry)
    expect(f.plain().join(" ")).not.toContain("retry")
    f.tracker.progress("a", retry)
    f.tracker.reset()
    f.tracker.progress("a", retry)
    expect(f.plain()).toEqual([])
  })
})

describe("formatToolTime", () => {
  it("shows seconds, then minutes and seconds", () => {
    expect(formatToolTime(0)).toBe("0s")
    expect(formatToolTime(12_900)).toBe("12s")
    expect(formatToolTime(64_000)).toBe("1m04s")
    expect(formatToolTime(3_720_000)).toBe("1h02m")
  })
})

describe("formatToolLimit", () => {
  it("shows a limit without a zero last part, and ms below one second", () => {
    expect(formatToolLimit(200)).toBe("200ms")
    expect(formatToolLimit(45_000)).toBe("45s")
    expect(formatToolLimit(90_000)).toBe("1m30s")
    expect(formatToolLimit(120_000)).toBe("2m")
    expect(formatToolLimit(600_000)).toBe("10m")
  })
})

describe("short targets", () => {
  it("removes the scheme, www. and a trailing slash", () => {
    expect(shortUrl("https://www.npr.org/sections/news/")).toBe("npr.org/sections/news")
    expect(shortUrl("http://apnews.com")).toBe("apnews.com")
  })
  it("shows paths relative to the cwd", () => {
    expect(shortTarget("Read", { file_path: `${CWD}/src/a.ts` }, CWD)).toBe("src/a.ts")
    expect(shortTarget("Read", { file_path: "src/b.ts" }, CWD)).toBe("src/b.ts")
    expect(shortTarget("Read", { file_path: "/etc/hosts" }, CWD)).toBe("/etc/hosts")
  })
  it("shows Grep as `pattern` in path", () => {
    expect(shortTarget("Grep", { pattern: "runToolCalls", path: `${CWD}/src` }, CWD)).toBe(
      '"runToolCalls" in src',
    )
    expect(shortTarget("Grep", { pattern: "x" }, CWD)).toBe('"x"')
  })
  it("cuts long text in the middle with …", () => {
    const cut = cutMiddle("abcdefghijklmnopqrstuvwxyz", 11)
    expect(cut).toBe("abcde…vwxyz")
    expect(displayWidth(cut)).toBe(11)
    expect(cutMiddle("short", 11)).toBe("short")
  })
})

describe("header and rows", () => {
  it("shows the header, rows in call order, and the last row with ╰", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://www.npr.org/sections/news/" })
    h.start("b", "Fetch", { url: "https://aljazeera.com" })
    h.start("c", "Read", { file_path: `${CWD}/src/sdk/tool-calls.ts` })
    h.start("d", "Grep", { pattern: "runToolCalls", path: `${CWD}/src/` })
    h.clock.now += 12_000
    expect(h.plain()).toEqual([
      "● Running 4 tools · 12s",
      "├ ○ ⤓ Fetch  npr.org/sections/news",
      "├ ● ⤓ Fetch  aljazeera.com",
      "├ ○ • Read   src/sdk/tool-calls.ts",
      '╰ ● ⌕ Grep   "runToolCalls" in src/',
    ])
  })

  it("has no stray `·` before the first timer tick", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Fetch", { url: "https://b.com" })
    const [header] = h.plain()
    expect(header).toBe("● Running 2 tools")
    expect(header?.endsWith("·")).toBe(false)
  })

  it("shows `· K queued` only when K > 0, and the dim ◌ on the side-by-side row", () => {
    const h = harness(2)
    h.tracker.queue("a", "Fetch", { url: "https://a.com" })
    h.tracker.queue("b", "Fetch", { url: "https://b.com" })
    h.tracker.queue("c", "Fetch", { url: "https://c.com" })
    h.tracker.start("a", "Fetch", { url: "https://a.com" }, true)
    h.tracker.start("b", "Fetch", { url: "https://b.com" }, true)
    h.clock.now += 4000
    expect(h.plain()).toEqual([
      "● Running 2 tools · 1 queued · 4s",
      "├ ○ ⤓ Fetch  a.com",
      "├ ● ⤓ Fetch  b.com",
      "╰ ◌ ⤓ c.com",
    ])
    // The queued call starts: it moves up into the list with a blinking dot.
    // The row above it is b (phase 0), so c takes phase 1.
    h.tracker.start("c", "Fetch", { url: "https://c.com" }, true)
    expect(h.plain()).toEqual([
      "● Running 3 tools · 4s",
      "├ ○ ⤓ Fetch  a.com",
      "├ ● ⤓ Fetch  b.com",
      expect.stringMatching(/^╰ ○ ⤓ Fetch {2}c\.com +0s$/),
    ])
  })

  it("shows a row time only when it differs from the header time by 2 s or more", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.clock.now += 1000
    h.start("b", "Fetch", { url: "https://b.com" })
    h.clock.now += 11_000
    h.start("c", "Fetch", { url: "https://c.com" })
    h.clock.now += 3000
    // header 15s; a: 15s (hidden); b: 14s (hidden); c: 3s (shown)
    const rows = h.plain()
    expect(rows[0]).toBe("○ Running 3 tools · 15s")
    expect(rows[1]).toMatch(/^├ [●○] ⤓ Fetch {2}a\.com$/)
    expect(rows[2]).toMatch(/^├ [●○] ⤓ Fetch {2}b\.com$/)
    expect(rows[3]).toMatch(/^╰ [●○] ⤓ Fetch {2}c\.com +3s$/)
    h.clock.now += 49_000
    expect(h.plain()[0]).toBe("● Running 3 tools · 1m04s")
  })

  it("counts the header from the oldest call that still runs", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.clock.now += 10_000
    h.start("b", "Fetch", { url: "https://b.com" })
    h.start("c", "Fetch", { url: "https://c.com" })
    h.clock.now += 5000
    expect(h.plain()[0]).toBe("○ Running 3 tools · 15s")
    h.tracker.end("a")
    expect(h.plain()[0]).toBe("○ Running 2 tools · 5s")
  })
})

describe("blink phases", () => {
  it("alternates one frame per second, and each row takes the phase opposite to the row above", () => {
    const h = harness()
    for (const [id, host] of [
      ["a", "a.com"],
      ["b", "b.com"],
      ["c", "c.com"],
    ] as const) {
      h.start(id, "Fetch", { url: `https://${host}` })
    }
    const dots = (rows: string[]) =>
      rows.map((row) => (row[0] === "●" || row[0] === "○" ? row[0] : row[2]))
    const first = dots(h.plain())
    expect(first).toEqual(["●", "○", "●", "○"])
    h.clock.now += BLINK_FRAME_MS
    expect(dots(h.plain())).toEqual(["○", "●", "○", "●"])
    h.clock.now += BLINK_FRAME_MS
    expect(dots(h.plain())).toEqual(first)
  })

  it("keeps the phase of a row when a row above it ends", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Fetch", { url: "https://b.com" })
    h.start("c", "Fetch", { url: "https://c.com" })
    const before = h.plain().map((row) => row[2])
    // rows: a ○, b ●, c ○
    expect(before.slice(1)).toEqual(["○", "●", "○"])
    h.tracker.end("a")
    const after = h.plain()
    expect(after[1]?.[2]).toBe("●") // b is first now, and keeps ●
    expect(after[2]?.[2]).toBe("○") // c keeps ○
  })

  it("gives a row that starts later the opposite phase of the row above it at its start", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Fetch", { url: "https://b.com" })
    h.start("c", "Fetch", { url: "https://c.com" })
    h.tracker.end("b")
    h.start("d", "Fetch", { url: "https://d.com" })
    // d is last, above it is c (phase 0): d takes phase 1.
    const rows = h.plain()
    expect(rows[3]?.[2]).toBe("●")
    expect(rows[2]?.[2]).toBe("○")
  })

  it("changes only the glyph of the dot, one color for the whole frame", () => {
    const look = { icon: "⤓", paint: (t: string) => `\x1b[36m${t}\x1b[39m` }
    const seen = new Set<string>()
    for (let ms = 0; ms < BLINK_FRAME_MS; ms += 50) seen.add(blinkDot(0, T0 + ms, look))
    expect([...seen]).toEqual(["\x1b[36m●\x1b[39m"])
    expect(blinkDot(0, T0 + BLINK_FRAME_MS, look)).toBe("\x1b[36m○\x1b[39m")
    expect(blinkDot(1, T0, look)).toBe("\x1b[36m○\x1b[39m")
  })

  it("never uses the terminal blink code", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Fetch", { url: "https://b.com" })
    expect(h.render().join("\n")).not.toContain("\x1b[5m")
    expect(h.render().join("\n")).not.toContain("38;2;")
  })
})

describe("limit", () => {
  const fill = (h: Frame, n: number) => {
    for (let i = 0; i < n; i++) h.start(`c${i}`, "Fetch", { url: `https://site${i}.com` })
  }

  it("shows at most 10 call rows and puts the rest side by side on the last row", () => {
    const h = harness()
    fill(h, 14)
    const rows = h.plain()
    expect(rows[0]).toBe("● Running 14 tools")
    expect(rows.filter((row) => row.startsWith("├"))).toHaveLength(9)
    const last = rows.filter((row) => row.startsWith("╰"))
    expect(last).toHaveLength(1)
    expect(rows.length).toBeLessThanOrEqual(1 + 10 + 1)
    expect(last[0]).toContain("site9.com")
    expect(last[0]).toContain("site13.com")
    expect(rows.join("\n")).not.toMatch(/more/)
  })

  it("keeps fewer rows when a terminal of 20 rows would pass half the height", () => {
    const h = harness()
    fill(h, 14)
    const rows = h.plain({ rows: 20 })
    expect(rows.length).toBeLessThanOrEqual(10)
    expect(rows[0]).toBe("● Running 14 tools")
    expect(rows.at(-1)?.startsWith("╰") || rows.at(-2)?.startsWith("╰")).toBe(true)
  })

  it("uses the same rule for a terminal of 30 rows", () => {
    const h = harness()
    fill(h, 14)
    expect(h.plain({ rows: 30 }).length).toBeLessThanOrEqual(15)
    expect(h.plain({ rows: 30 }).length).toBeGreaterThan(h.plain({ rows: 20 }).length)
  })

  it("wraps the side-by-side row to 2 lines and cuts with …", () => {
    const h = harness()
    fill(h, 40)
    const rows = h.plain({ columns: 60, rows: 20 })
    const start = rows.findIndex((row) => row.startsWith("╰"))
    const side = rows.slice(start)
    expect(side.length).toBeLessThanOrEqual(2)
    expect(side[0]).toMatch(/^╰ [●○] ⤓ site\d+\.com {3}[●○] ⤓/)
    if (side[1]) expect(side[1].startsWith("  ")).toBe(true)
    expect(side.join("")).toContain("…")
    for (const row of rows) expect(effectiveDisplayWidth(row)).toBeLessThanOrEqual(59)
  })

  it("keeps every row inside the width", () => {
    const h = harness()
    h.start("a", "Fetch", { url: `https://${"very-long-host-name.".repeat(8)}example.com/path` })
    h.start("b", "Read", { file_path: `${CWD}/${"deep/".repeat(30)}file.ts` })
    for (const row of h.plain({ columns: 50 })) expect(effectiveDisplayWidth(row)).toBeLessThan(50)
  })
})

describe("one call", () => {
  it("is one row with no tree, and the dot blinks", () => {
    const h = harness()
    h.tracker.queue("a", "Fetch", { url: "https://www.npr.org/sections/news/" })
    h.tracker.start("a", "Fetch", { url: "https://www.npr.org/sections/news/" }, false)
    h.clock.now += 3000
    expect(h.plain()).toEqual(["● Running ⤓ Fetch  npr.org/sections/news · 3s"])
    h.clock.now += BLINK_FRAME_MS
    expect(h.plain()).toEqual(["○ Running ⤓ Fetch  npr.org/sections/news · 4s"])
  })

  it("has no stray `·` in its first second", () => {
    const h = harness()
    h.tracker.start("a", "Fetch", { url: "https://a.com" }, false)
    expect(h.plain()).toEqual(["○ Running ⤓ Fetch  a.com"])
  })

  it("shows a serial call that waits as nothing queued", () => {
    const h = harness(10)
    h.tracker.queue("a", "Bash", { command: "ls" })
    h.tracker.queue("b", "Read", { file_path: "x" })
    h.tracker.start("a", "Bash", { command: "ls" }, false)
    expect(h.plain()).toHaveLength(1)
  })
})

describe("Bash time limit", () => {
  /** The plain rows with every dot as `○`: the blink is not the subject here. */
  const still = (rows: string[]): string[] => rows.map((row) => row.replace(/●/g, "○"))

  it("one call: shows the elapsed time and the default limit", () => {
    const h = harness()
    h.start("a", "Bash", { command: "bun test" }, false)
    h.clock.now += 10_000
    expect(still(h.plain())).toEqual(["○ Running » Bash  bun test · 10s / 2m"])
    // Dim, as the elapsed time of the other tools.
    expect(h.render()[0]).toEndWith("\x1b[2m · 10s / 2m\x1b[22m")
  })

  it("one call: shows the limit at once, in the first second", () => {
    const h = harness()
    h.start("a", "Bash", { command: "bun test" }, false)
    expect(still(h.plain())).toEqual(["○ Running » Bash  bun test · timeout 2m"])
    h.clock.now += 999
    expect(still(h.plain())).toEqual(["○ Running » Bash  bun test · timeout 2m"])
    h.clock.now += 1
    expect(still(h.plain())).toEqual(["○ Running » Bash  bun test · 1s / 2m"])
  })

  it("one call: uses the limit of the input, with the rules of core", () => {
    const limitOf = (timeout: unknown): string => {
      const h = harness()
      h.start("a", "Bash", { command: "x", timeout }, false)
      h.clock.now += 5000
      return still(h.plain())[0] ?? ""
    }
    expect(limitOf(30_000)).toBe("○ Running » Bash  x · 5s / 30s")
    expect(limitOf(90_000)).toBe("○ Running » Bash  x · 5s / 1m30s")
    // Above the maximum: core decreases it to 10 minutes.
    expect(limitOf(3_600_000)).toBe("○ Running » Bash  x · 5s / 10m")
    // 0, a negative value and a non-number: the default. No "no limit".
    expect(limitOf(0)).toBe("○ Running » Bash  x · 5s / 2m")
    expect(limitOf(-1)).toBe("○ Running » Bash  x · 5s / 2m")
    expect(limitOf("abc")).toBe("○ Running » Bash  x · 5s / 2m")
  })

  it("one call: the longer suffix stays inside the width, and the target gives way", () => {
    const h = harness()
    h.start("a", "Bash", { command: `cd /some/long/path && ${"bun test ".repeat(20)}` }, false)
    h.clock.now += 10_000
    for (const columns of [80, 50, 40, 30]) {
      const [row = ""] = h.plain({ columns })
      expect(effectiveDisplayWidth(row), String(columns)).toBeLessThan(columns)
      expect(row, String(columns)).toEndWith(" · 10s / 2m")
    }
    // No room for the limit: the suffix is the elapsed time only, as before.
    expect(still(h.plain({ columns: 24 }))).toEqual(["○ Running » Bash · 10s"])
  })

  it("a row of the tree: a Bash row always shows its time and limit", () => {
    const h = harness()
    h.start("a", "Bash", { command: "bun test", timeout: 300_000 })
    h.start("b", "Read", { file_path: "src/x.ts" })
    const first = still(h.plain({ columns: 40 }))
    expect(first[0]).toBe("○ Running 2 tools")
    expect(first[1]).toMatch(/^├ ○ » Bash  bun test +timeout 5m$/)
    expect(first[2]).toBe("╰ ○ • Read  src/x.ts")
    h.clock.now += 10_000
    const rows = still(h.plain({ columns: 40 }))
    expect(rows[0]).toBe("○ Running 2 tools · 10s")
    expect(rows[1]).toMatch(/^├ ○ » Bash  bun test +10s \/ 5m$/)
    expect(rows[2]).toBe("╰ ○ • Read  src/x.ts")
    // The time is at the right edge, dim.
    expect(effectiveDisplayWidth(rows[1] ?? "")).toBe(39)
    expect(h.render({ columns: 40 })[1]).toEndWith("\x1b[2m10s / 5m\x1b[22m")
  })

  it("a row of the tree: stays inside the width, and shows no timer growth while paused", () => {
    const h = harness()
    h.start("a", "Bash", { command: `echo ${"long ".repeat(40)}` })
    h.start("b", "Read", { file_path: "src/x.ts" })
    h.clock.now += 10_000
    for (const columns of [80, 50, 30]) {
      const row = h.plain({ columns })[1] ?? ""
      expect(effectiveDisplayWidth(row), String(columns)).toBeLessThan(columns)
      expect(row, String(columns)).toEndWith("10s / 2m")
    }
    const paused = h.plain({ columns: 50, paused: true })[1] ?? ""
    expect(paused).toEndWith("timeout 2m")
    expect(effectiveDisplayWidth(paused)).toBeLessThan(50)
  })

  it("the other tools do not change, also with a `timeout` input", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com", timeout: 5000 }, false)
    expect(still(h.plain())).toEqual(["○ Running ⤓ Fetch  a.com"])
    h.clock.now += 10_000
    expect(still(h.plain())).toEqual(["○ Running ⤓ Fetch  a.com · 10s"])
    h.start("b", "Read", { file_path: "src/x.ts" })
    h.clock.now += 1000
    expect(still(h.plain())).toEqual([
      "○ Running 2 tools · 11s",
      "├ ○ ⤓ Fetch  a.com",
      expect.stringMatching(/^╰ ○ • Read   src\/x\.ts +1s$/),
    ])
  })
})

describe("paused", () => {
  it("shows `○ Paused · N tools`, dim ○ rows, and no blink", () => {
    const h = harness()
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Read", { file_path: "src/x.ts" })
    h.clock.now += 12_000
    const a = h.plain({ paused: true })
    expect(a).toEqual(["○ Paused · 2 tools · 12s", "├ ○ ⤓ Fetch  a.com", "╰ ○ • Read   src/x.ts"])
    h.clock.now += BLINK_FRAME_MS
    expect(h.plain({ paused: true }).slice(1)).toEqual(a.slice(1))
    expect(h.render({ paused: true }).join("")).toContain("\x1b[2m")
  })
})

describe("tracker", () => {
  it("keeps the queue order and forgets a call when it ends", () => {
    const h = harness()
    h.tracker.queue("a", "Read")
    h.tracker.queue("b", "Read")
    expect(h.tracker.snapshot().running).toHaveLength(0)
    h.tracker.start("b", "Read", {}, true)
    expect(h.tracker.snapshot().running.map((c) => c.id)).toEqual(["b"])
    h.tracker.end("a")
    h.tracker.end("b")
    expect(h.tracker.hasRunning()).toBe(false)
  })

  it("removes the row in the same frame as the block (held, then released)", () => {
    const events: string[] = []
    const h = harness()
    h.tracker.setFrameHooks({ begin: () => events.push("begin"), end: () => events.push("end") })
    h.start("a", "Fetch", { url: "https://a.com" })
    h.start("b", "Fetch", { url: "https://b.com" })
    h.tracker.subscribe(() => events.push("changed"))
    h.tracker.holdFrame()
    events.push("block written")
    h.tracker.end("a")
    expect(events).toEqual(["begin", "block written", "changed", "end"])
    expect(h.plain()).toEqual(["● Running ⤓ Fetch  b.com"])
  })

  it("releases a held frame at reset", () => {
    const events: string[] = []
    const h = harness()
    h.tracker.setFrameHooks({ begin: () => events.push("begin"), end: () => events.push("end") })
    h.tracker.holdFrame()
    h.tracker.reset()
    expect(events).toEqual(["begin", "end"])
  })
})

describe("glyph width", () => {
  it("● ○ ◌ are 1 cell for the layout, so rows line up", () => {
    for (const glyph of ["●", "○", "◌", "├", "╰", "…"]) {
      expect(effectiveDisplayWidth(glyph)).toBe(1)
    }
  })
})
