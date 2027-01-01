/**
 * A terminal signal host with process events and timers in memory, for the
 * tests of `ui/terminal/terminal-signals.ts`.
 *
 * @module test-utils/terminal-signals-bench
 */

import { createTerminalSignalHost } from "../ui/terminal/terminal-signals.ts"

/** The permission of each code. */
export const ALL = [0, 2, 7, 9, 99, 777, 7501].map((code) => `ui:osc:${code}`)
/** The facts of a terminal that permits output. */
export const TTY = { env: { TERM: "xterm-256color" }, isTTY: true }

/** One sequence with its frame. */
export const osc = (code: number, payload: string): string => `\x1b]${code};${payload}\x1b\\`

/** Process events in memory, with the order of the real emitter. */
class FakeEvents {
  readonly list: { event: string; listener: () => void }[] = []
  on(event: string, listener: () => void): void {
    this.list.push({ event, listener })
  }
  prependListener(event: string, listener: () => void): void {
    this.list.unshift({ event, listener })
  }
  off(event: string, listener: () => void): void {
    const at = this.list.findIndex((item) => item.event === event && item.listener === listener)
    if (at !== -1) this.list.splice(at, 1)
  }
  emit(event: string): void {
    for (const item of this.list.filter((each) => each.event === event)) item.listener()
  }
}

/** A new host. `attach` records each write call in `writes`. */
export function setup() {
  const events = new FakeEvents()
  const timers = new Set<{ fn: () => void; ms: number }>()
  const host = createTerminalSignalHost({
    events,
    schedule: (fn, ms) => {
      const timer = { fn, ms }
      timers.add(timer)
      return () => timers.delete(timer)
    },
  })
  const writes: string[] = []
  const warnings: string[] = []
  const plugin = (id = "p", permissions: readonly string[] = ALL) =>
    host.forPlugin(id, permissions, (message) => warnings.push(message))
  return {
    host,
    events,
    timers,
    writes,
    warnings,
    plugin,
    attach: (facts = TTY) => host.attach({ ...facts, write: (s) => writes.push(s) }),
    runTimers: () => {
      for (const timer of timers) {
        timers.delete(timer)
        timer.fn()
      }
    },
  }
}

/** Claim one code for the plugin `p`. */
export function slotOf(s: ReturnType<typeof setup>, code: number, opts?: { crash?: string }) {
  const slot = s.plugin().claim(code, opts)
  if (slot === null) throw new Error(`no slot for ${code}`)
  return slot
}
