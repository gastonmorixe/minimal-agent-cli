/**
 * Process exit on a terminal signal, under the compact gate (design
 * 2026-11-29 "compact-no-abort": only the user can abort a compact).
 *
 * 1. SIGINT is the user: restore the terminal and exit at once, also while
 *    a SIGTERM or SIGHUP exit waits.
 * 2. SIGTERM and SIGHUP are not the user: wait for every exit guard (for
 *    example the compact gate `whenIdle`), then restore and exit. A second
 *    SIGTERM or SIGHUP while one waits does nothing more.
 * 3. A guard that rejects does not block the exit.
 *
 * @module editor/signal-exit
 */

/** A terminal signal that ends the process. */
export type ExitSignal = "SIGINT" | "SIGTERM" | "SIGHUP"

/** The side effects of an exit (injected in tests). */
export interface SignalExitIo {
  restore: () => void
  exit: (code: number) => void
}

const guards = new Set<() => Promise<void>>()
let waiting = false

/**
 * Register work that a SIGTERM or SIGHUP exit waits for.
 *
 * @param guard - Resolves when the work is done.
 * @returns A function that removes the guard.
 */
export function registerExitGuard(guard: () => Promise<void>): () => void {
  guards.add(guard)
  return () => {
    guards.delete(guard)
  }
}

/** The shell exit code of a signal: 128 plus the signal number. */
export function signalExitCode(sig: ExitSignal): number {
  return 128 + (sig === "SIGINT" ? 2 : sig === "SIGTERM" ? 15 : 1)
}

/**
 * Exit the process for `sig`. See the module doc for when it waits.
 *
 * @param sig - The signal that came.
 * @param io - Restore the terminal, and exit.
 */
export async function exitOnSignal(sig: ExitSignal, io: SignalExitIo): Promise<void> {
  if (sig !== "SIGINT") {
    if (waiting) return
    waiting = true
    try {
      await Promise.allSettled([...guards].map((g) => g()))
    } finally {
      waiting = false
    }
  }
  io.restore()
  io.exit(signalExitCode(sig))
}
