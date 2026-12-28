import { describe, expect, it } from "bun:test"
import { waitFor, waitForScreen, waitForSync } from "./wait-for.ts"

/** Runs `fn` and returns the error that it throws. Fails when it does not throw. */
function thrownBy(fn: () => unknown): Error {
  try {
    fn()
  } catch (e) {
    return e as Error
  }
  throw new Error("expected a throw")
}

describe("waitForSync", () => {
  it("returns the value when the probe becomes true, after more than one call", () => {
    let calls = 0
    const value = waitForSync(() => (++calls >= 3 ? "ready" : undefined), {
      timeoutMs: 100,
      intervalMs: 1,
      what: "third call",
    })
    expect(value).toBe("ready")
    expect(calls).toBe(3)
  })

  it("returns at once when the probe is true at the first call", () => {
    let calls = 0
    const start = performance.now()
    const value = waitForSync(
      () => {
        calls++
        return 7
      },
      { timeoutMs: 100, intervalMs: 50, what: "first call" },
    )
    expect(value).toBe(7)
    expect(calls).toBe(1)
    // No sleep: far below one interval.
    expect(performance.now() - start).toBeLessThan(40)
  })

  it("keeps the wait for undefined, null and false, and stops for 0 and an empty string", () => {
    const results: unknown[] = [undefined, null, false, 0]
    let i = 0
    expect(waitForSync(() => results[i++], { timeoutMs: 100, intervalMs: 1, what: "zero" })).toBe(0)
    expect(i).toBe(4)
    expect(waitForSync(() => "", { timeoutMs: 100, intervalMs: 1, what: "empty" })).toBe("")
  })

  it("throws on timeout with the state name, the elapsed ms and the onTimeout text", () => {
    let calls = 0
    const err = thrownBy(() =>
      waitForSync(
        () => {
          calls++
          return false
        },
        { timeoutMs: 20, intervalMs: 5, what: "REPL ready", onTimeout: () => "extra detail" },
      ),
    )
    expect(err.message).toContain('"REPL ready"')
    expect(err.message).toMatch(/did not occur in \d+ ms \(limit 20 ms\)/)
    expect(err.message).toContain("extra detail")
    // It did poll, and it did not stop before the limit.
    expect(calls).toBeGreaterThan(1)
    const elapsed = Number(/in (\d+) ms/.exec(err.message)?.[1])
    expect(elapsed).toBeGreaterThanOrEqual(20)
  })

  it("lets an error of the probe pass, and does not call the probe again", () => {
    let calls = 0
    const err = thrownBy(() =>
      waitForSync(
        () => {
          calls++
          throw new Error("pane is gone")
        },
        { timeoutMs: 50, intervalMs: 1, what: "never" },
      ),
    )
    expect(err.message).toBe("pane is gone")
    expect(calls).toBe(1)
  })
})

describe("waitFor (async)", () => {
  it("returns the value of a promise probe after more than one call", async () => {
    let calls = 0
    const value = await waitFor(async () => (++calls >= 3 ? { ok: calls } : null), {
      timeoutMs: 100,
      intervalMs: 1,
      what: "third call",
    })
    expect(value).toEqual({ ok: 3 })
    expect(calls).toBe(3)
  })

  it("rejects on timeout with the state name and the onTimeout text", async () => {
    let calls = 0
    const pending = waitFor(
      () => {
        calls++
        return undefined
      },
      { timeoutMs: 20, intervalMs: 5, what: "turn end", onTimeout: () => "last event: none" },
    )
    await expect(pending).rejects.toThrow(/"turn end" did not occur in \d+ ms \(limit 20 ms\)/)
    await expect(pending).rejects.toThrow("last event: none")
    expect(calls).toBeGreaterThan(1)
  })
})

describe("waitForScreen", () => {
  it("returns the screen that has the string", () => {
    const screens = ["", "loading", "❯ \nstatus row"]
    let calls = 0
    const screen = waitForScreen(() => screens[Math.min(calls++, 2)] ?? "", "❯", {
      timeoutMs: 100,
      intervalMs: 1,
      what: "prompt",
    })
    expect(screen).toBe("❯ \nstatus row")
    expect(calls).toBe(3)
  })

  it("accepts a RegExp, and returns at once when the first screen has the match", () => {
    let calls = 0
    const screen = waitForScreen(
      () => {
        calls++
        return "12:00 ❯ old\n❯ now"
      },
      /^❯ now$/m,
      { timeoutMs: 100, what: "prompt row" },
    )
    expect(screen).toContain("❯ now")
    expect(calls).toBe(1)
  })

  it("puts the state name, the wanted text and the LAST screen in the timeout error", () => {
    let calls = 0
    const err = thrownBy(() =>
      waitForScreen(() => `frame ${++calls}`, "✘ ABORTED", {
        timeoutMs: 20,
        intervalMs: 5,
        what: "abort echo",
      }),
    )
    expect(calls).toBeGreaterThan(1)
    expect(err.message).toContain('"abort echo"')
    expect(err.message).toContain("wanted: ✘ ABORTED")
    // The last screen, not the first one.
    expect(err.message.endsWith(`last screen:\nframe ${calls}`)).toBe(true)
  })
})
