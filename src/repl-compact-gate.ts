/**
 * The compact gate of the live REPL: while a compact job runs, the REPL
 * starts nothing else, and only the user can abort the job.
 *
 * 1. A compact that the CLI starts (`/compact`, its fallback, the
 *    context-exceeded recovery) runs through {@link CompactGate.run}. The
 *    core can also hold a job (`AgentCore.compacting`), for example a
 *    `CompactContext` request that waits for a safe point. Both count as
 *    {@link CompactGate.active}.
 * 2. While the gate is active the turn loop starts no turn, and slash
 *    commands go into the prompt queue (FIFO with the prompts).
 * 3. Esc and Ctrl+C reach the gate through the abort bus. Outside a turn
 *    the gate owns the bus controller and tells the editor that work
 *    started, so the abort-quit FSM routes Esc and Ctrl+C to an abort.
 *    A user abort calls `AgentCore.abortCompact()`. A programmatic abort
 *    (Alt+M mode interrupt) never aborts the job.
 * 4. Process exit: a user interrupt (terminal SIGINT, Ctrl+C x2, the
 *    escape hatch) aborts the job first. SIGTERM and SIGHUP wait for
 *    {@link CompactGate.whenIdle} (see `editor/signal-exit.ts`).
 *
 * @module repl-compact-gate
 */

import type { StatusBus, StatusHandle } from "@minimal-agent/core/host/status-bus"
import type { AbortBus, AbortReason } from "./bus/abort-bus.ts"

/** The core members the gate uses (`AgentCore`). */
export interface CompactJobCore {
  readonly compacting: boolean
  abortCompact(): boolean
  whenCompactIdle(): Promise<void>
}

/** Collaborators of the gate. */
export interface CompactGateDeps {
  /** The live core, or null when the agent has no core (tests, legacy). */
  core: () => CompactJobCore | null
  /** The abort bus that Esc and Ctrl+C drive. */
  abortBus: AbortBus
  /** True while a model turn runs (the turn owns the abort bus then). */
  turnRunning: () => boolean
  /** The status bus for the "compacting" row. */
  statusBus?: StatusBus
  /** The number of items that wait in the prompt queue. */
  queuedCount: () => number
  /** Editor hooks of the abort-quit FSM. */
  notifyWorkStart?: () => void
  notifyWorkEnd?: () => void
  /** Called when the gate state changes (wake the loop, repaint). */
  onChange: () => void
  /** Poll interval while only the core holds a job. Default 50 ms. */
  pollMs?: number
}

/** The status row text of a running compact. */
export function compactStatusLabel(queued: number): string {
  return queued > 0 ? `Compacting context · ${queued} queued` : "Compacting context"
}

/** See the module doc. */
export class CompactGate {
  private local = 0
  private readonly jobs = new Set<Promise<unknown>>()
  private ownsBus = false
  private status: StatusHandle | null = null
  private readonly onBusAbort = (reason: AbortReason): void => {
    if (reason.kind === "programmatic") return
    this.abort()
  }

  constructor(private readonly deps: CompactGateDeps) {
    deps.abortBus.on("abort", this.onBusAbort)
  }

  /** True while a CLI compact runs, or the core holds a compact job. */
  active(): boolean {
    return this.local > 0 || this.deps.core()?.compacting === true
  }

  /**
   * Run one compact as an exclusive job of the REPL.
   *
   * @param work - The compact work (a dispatch, the fallback, a recovery).
   * @returns The result of `work`.
   */
  run<T>(work: () => Promise<T>): Promise<T> {
    if (this.local === 0 && !this.deps.turnRunning()) {
      this.deps.abortBus.beginTurn()
      this.ownsBus = true
      this.deps.notifyWorkStart?.()
    }
    this.local++
    this.refresh()
    const job = (async () => {
      try {
        return await work()
      } finally {
        this.local--
        if (this.local === 0) this.release()
        this.refresh()
        this.deps.onChange()
      }
    })()
    this.jobs.add(job)
    void job.then(
      () => this.jobs.delete(job),
      () => this.jobs.delete(job),
    )
    return job
  }

  /** User abort: abort the core job. Returns true when a job was aborted. */
  abort(): boolean {
    if (!this.active()) return false
    return this.deps.core()?.abortCompact() === true
  }

  /** Resolves when no compact runs. Never rejects. */
  async whenIdle(): Promise<void> {
    while (this.active()) {
      await Promise.allSettled([...this.jobs, this.deps.core()?.whenCompactIdle()])
      if (this.active()) await new Promise((r) => setTimeout(r, this.deps.pollMs ?? 50))
    }
  }

  /** Repaint the status row (queued count). Call it after a queue change. */
  refresh(): void {
    if (this.local === 0) {
      this.status?.clear()
      this.status = null
      return
    }
    const label = compactStatusLabel(this.deps.queuedCount())
    if (this.status) this.status.update(label)
    else {
      this.status =
        this.deps.statusBus?.create(label, {
          notificationId: "agent.compact",
          category: "agent",
        }) ?? null
    }
  }

  /** Stop listening to the abort bus. */
  dispose(): void {
    this.deps.abortBus.off("abort", this.onBusAbort)
    this.status?.clear()
    this.status = null
  }

  private release(): void {
    if (!this.ownsBus) return
    this.ownsBus = false
    this.deps.abortBus.endTurn()
    this.deps.notifyWorkEnd?.()
  }
}
