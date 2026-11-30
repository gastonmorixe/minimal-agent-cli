/**
 * Signal exit under the compact gate: SIGTERM and SIGHUP wait for every exit
 * guard (a running compact), SIGINT is the user and exits at once.
 *
 * @module editor/signal-exit.test
 */

import { describe, expect, it } from "bun:test"

import { exitOnSignal, registerExitGuard } from "./signal-exit.ts"

function gate(): { promise: Promise<void>; open: () => void } {
  let open: () => void = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

describe("exitOnSignal", () => {
  it("SIGTERM and SIGHUP wait for the guards, then restore and exit", async () => {
    for (const [sig, code] of [
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const) {
      const compact = gate()
      const order: string[] = []
      const unguard = registerExitGuard(() => compact.promise)
      const done = exitOnSignal(sig, {
        restore: () => order.push("restore"),
        exit: (c) => order.push(`exit ${c}`),
      })
      await Bun.sleep(5)
      expect(order).toEqual([])
      compact.open()
      await done
      unguard()
      expect(order).toEqual(["restore", `exit ${code}`])
    }
  })

  it("SIGINT is the user: it exits at once, also while a guard waits", async () => {
    const compact = gate()
    const order: string[] = []
    const unguard = registerExitGuard(() => compact.promise)
    const io = {
      restore: () => order.push("restore"),
      exit: (c: number) => order.push(`exit ${c}`),
    }
    void exitOnSignal("SIGTERM", io)
    await exitOnSignal("SIGINT", io)
    expect(order).toEqual(["restore", "exit 130"])
    unguard()
    compact.open()
  })

  it("a guard that rejects does not block the exit", async () => {
    const order: string[] = []
    const unguard = registerExitGuard(() => Promise.reject(new Error("guard bug")))
    await exitOnSignal("SIGTERM", { restore: () => {}, exit: (c) => order.push(`exit ${c}`) })
    unguard()
    expect(order).toEqual(["exit 143"])
  })

  it("an unregistered guard is not awaited", async () => {
    const order: string[] = []
    const unguard = registerExitGuard(() => new Promise(() => {}))
    unguard()
    await exitOnSignal("SIGHUP", { restore: () => {}, exit: (c) => order.push(`exit ${c}`) })
    expect(order).toEqual(["exit 129"])
  })
})
