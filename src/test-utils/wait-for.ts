// Shared wait helpers for tests.
//
// A fixed sleep is a guess about the speed of the machine. On a slow or loaded
// machine the guess is wrong, and the test fails in a way that looks like a
// product fault. A poll waits for a state that the test can see, and has a
// limit. When the limit passes, the error names the state and shows the last
// data, so a failure is easy to read.
//
// A poll must not hide a lost input. Send a key one time, after the state that
// the key needs is on the screen. Do not send it again inside the probe.

/** Options of {@link waitFor} and {@link waitForSync}. */
export interface WaitForOptions {
  /**
   * The limit in ms. It has no default: each caller states its limit. It
   * limits the polling: the helper reads the clock between two probe calls.
   * It does not stop a probe call that hangs.
   */
  timeoutMs: number
  /** The time between two probe calls in ms. The default is 50. */
  intervalMs?: number
  /** A short name of the state. The timeout error starts with it. */
  what: string
  /** More text for the timeout error, for example the last screen. */
  onTimeout?: () => string
}

/** Options of {@link waitForScreen}. The helper adds the last screen itself. */
export type WaitForScreenOptions = Omit<WaitForOptions, "onTimeout">

/** A probe result that ends the wait: all values but these three. */
type Ready<T> = Exclude<T, undefined | null | false>

const DEFAULT_INTERVAL_MS = 50

function isReady<T>(value: T): value is Ready<T> {
  return value !== undefined && value !== null && value !== false
}

function timeoutError(opts: WaitForOptions, elapsedMs: number): Error {
  const extra = opts.onTimeout ? `\n${opts.onTimeout()}` : ""
  return new Error(
    `waitFor: "${opts.what}" did not occur in ${Math.round(elapsedMs)} ms ` +
      `(limit ${opts.timeoutMs} ms)${extra}`,
  )
}

/** The sleep before the next probe call, or `null` when the limit passed. */
function nextSleepMs(opts: WaitForOptions, elapsedMs: number): number | null {
  if (elapsedMs >= opts.timeoutMs) return null
  return Math.min(opts.intervalMs ?? DEFAULT_INTERVAL_MS, opts.timeoutMs - elapsedMs)
}

/**
 * Calls `probe` again and again until it returns a value that is not
 * `undefined`, `null` or `false`. Returns that value.
 *
 * The first call is immediate. The last call is at the limit or after it, so a
 * state that occurs just before the limit is not lost. When the limit passes,
 * the function throws an error with `what`, the elapsed ms and the `onTimeout`
 * text. An error that `probe` throws stops the wait at once.
 *
 * This form blocks the thread (`Bun.sleepSync`). Use it in a test that drives a
 * different process with `spawnSync`, for example a tmux pane.
 */
export function waitForSync<T>(probe: () => T, opts: WaitForOptions): Ready<T> {
  const start = performance.now()
  for (;;) {
    const value = probe()
    if (isReady(value)) return value
    const elapsed = performance.now() - start
    const sleepMs = nextSleepMs(opts, elapsed)
    if (sleepMs === null) throw timeoutError(opts, elapsed)
    Bun.sleepSync(sleepMs)
  }
}

/**
 * The async form of {@link waitForSync}. The probe can return a promise. Use it
 * when the state changes in the test process itself, because the sync form
 * would stop the event loop.
 */
export async function waitFor<T>(
  probe: () => T | Promise<T>,
  opts: WaitForOptions,
): Promise<Ready<T>> {
  const start = performance.now()
  for (;;) {
    const value = await probe()
    if (isReady(value)) return value
    const elapsed = performance.now() - start
    const sleepMs = nextSleepMs(opts, elapsed)
    if (sleepMs === null) throw timeoutError(opts, elapsed)
    await Bun.sleep(sleepMs)
  }
}

/**
 * Polls `capture` until `match` is on the screen. Returns the screen text that
 * has the match.
 *
 * `match` is a string (a plain substring test) or a RegExp. The timeout error
 * has the LAST screen, so a failure shows what the terminal had. This form
 * blocks the thread, the same as {@link waitForSync}.
 */
export function waitForScreen(
  capture: () => string,
  match: string | RegExp,
  opts: WaitForScreenOptions,
): string {
  let last = ""
  waitForSync(
    () => {
      last = capture()
      return typeof match === "string" ? last.includes(match) : match.test(last)
    },
    { ...opts, onTimeout: () => `wanted: ${String(match)}\nlast screen:\n${last}` },
  )
  return last
}
