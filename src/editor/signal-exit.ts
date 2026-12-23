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

/** Options for {@link registerExitGuard}. */
export interface ExitGuardOptions {
  /** Optional upper bound (ms) so a slow cleanup guard never hangs signal exit. */
  readonly timeoutMs?: number
}

interface GuardEntry {
  readonly fn: () => Promise<void>
  readonly timeoutMs?: number
}

const guards = new Set<GuardEntry>()
let waiting = false

/**
 * Register work that a SIGTERM or SIGHUP exit waits for.
 *
 * @param guard - Resolves when the work is done.
 * @param opts - Optional timeout bound for cleanup guards.
 * @returns A function that removes the guard.
 */
export function registerExitGuard(guard: () => Promise<void>, opts?: ExitGuardOptions): () => void {
  const entry: GuardEntry = {
    fn: guard,
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  }
  guards.add(entry)
  return () => {
    guards.delete(entry)
  }
}

async function runGuard(entry: GuardEntry): Promise<void> {
  const work = Promise.resolve().then(() => entry.fn())
  work.catch(() => {})
  if (entry.timeoutMs === undefined || entry.timeoutMs <= 0) {
    await work
    return
  }
  const deadline = AbortSignal.timeout(entry.timeoutMs)
  let onTimeout: (() => void) | undefined
  const timer = new Promise<void>((resolve) => {
    onTimeout = () => resolve()
    deadline.addEventListener("abort", onTimeout, { once: true })
  })
  try {
    await Promise.race([work, timer])
  } finally {
    if (onTimeout) deadline.removeEventListener("abort", onTimeout)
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
      await Promise.allSettled([...guards].map((g) => runGuard(g)))
    } finally {
      waiting = false
    }
  }
  io.restore()
  io.exit(signalExitCode(sig))
}
