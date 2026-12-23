import { describe, expect, it } from "bun:test"

import { exitOnSignal, registerExitGuard } from "../editor/signal-exit.ts"
import { teardownSessionRun } from "./entry-exit.ts"
import { createShutdownCoordinator } from "./graceful-shutdown.ts"

describe("graceful shutdown coordinator", () => {
  it("disposes attached loader and terminates children once (idempotent)", async () => {
    const order: string[] = []
    const coordinator = createShutdownCoordinator({
      graceMs: 100,
      terminateChildren: async (ms) => {
        order.push(`children:${ms}`)
      },
    })
    coordinator.attachLoader({
      dispose: async (opts) => {
        order.push(`loader:${opts?.graceMs}`)
      },
    })

    await coordinator.dispose()
    await coordinator.dispose()
    expect(order).toEqual(["loader:100", "children:100"])
  })

  it("bounds slow exit guards with timeoutMs so SIGTERM never hangs", async () => {
    const order: string[] = []
    const unregister = registerExitGuard(() => new Promise(() => {}), { timeoutMs: 40 })
    const t0 = Date.now()
    await exitOnSignal("SIGTERM", {
      restore: () => order.push("restore"),
      exit: (code) => order.push(`exit:${code}`),
    })
    const elapsed = Date.now() - t0
    unregister()

    expect(elapsed).toBeLessThan(500)
    expect(order).toEqual(["restore", "exit:143"])
  })

  it("REPL teardownSessionRun awaits coordinator.dispose() before hard exit(0) and stays idempotent", async () => {
    const order: string[] = []
    const coordinator = createShutdownCoordinator({
      graceMs: 100,
      terminateChildren: async () => {
        await new Promise((r) => setTimeout(r, 10))
        order.push("children:terminated")
      },
    })
    coordinator.attachLifecycle(
      {
        sessionEnd: () => {
          order.push("coordinator:sessionEnd")
        },
      },
      () => ({ sid: "s1", cwd: "/work", model: "m1" }),
    )
    coordinator.attachLoader({
      dispose: async () => {
        await new Promise((r) => setTimeout(r, 10))
        order.push("loader:disposed")
      },
    })

    await teardownSessionRun(
      {
        sessionEnd: () => {
          order.push("host:sessionEnd")
        },
      },
      "/work",
      "m1",
      {
        close: async () => {
          order.push("highlighter:closed")
        },
      },
      coordinator,
    )
    order.push("exit:0")
    // Simulates main()'s finally running after an injected exit(0) throws.
    await coordinator.dispose()

    expect(order).toEqual([
      "host:sessionEnd",
      "highlighter:closed",
      "loader:disposed",
      "children:terminated",
      "exit:0",
    ])
  })
})
