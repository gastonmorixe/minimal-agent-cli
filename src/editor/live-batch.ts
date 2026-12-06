/**
 * The live-area batch of the editor, and the helpers of the status rows.
 *
 * `LiveBatch.run(fn)` holds the live-area repaints that `fn` asks for. At the
 * end of the outer batch, one repaint runs when something asked for one.
 * The frame clock (`ui/frame-clock.ts`) runs all commits of one frame in one
 * batch, so the tool tree, the status row and all slots change in one paint.
 * Stream and scrollback writes do not go through the batch.
 *
 * @module editor/live-batch
 */

/** Counts the nested batches and holds one repaint until the outer batch ends. */
export class LiveBatch {
  private depth = 0
  private dirty = false

  constructor(private readonly repaint: () => void) {}

  /** Run `fn`. The repaints it asks for become one repaint at the end. */
  run(fn: () => void): void {
    this.depth++
    let threw = true
    try {
      fn()
      threw = false
    } finally {
      this.depth--
      if (this.depth === 0 && this.dirty) {
        this.dirty = false
        if (threw) this.repaintAfterThrow()
        else this.repaint()
      }
    }
  }

  /** The repaint after `fn` threw: a second throw must not hide the first. */
  private repaintAfterThrow(): void {
    try {
      this.repaint()
    } catch {
      // The error of `fn` goes on. This error is a result of it.
    }
  }

  /** Ask for a repaint: at once outside a batch, else at the end of the batch. */
  request(): void {
    if (this.depth > 0) {
      this.dirty = true
      return
    }
    this.repaint()
  }
}

/** True when two status row lists have the same rows. */
export function statusRowsEqual(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === b) return true
  if (a === null || b === null || a.length !== b.length) return false
  return a.every((row, idx) => row === b[idx])
}

/** The status band: each row clamped to the live width. At least one row. */
export function statusBand(rows: readonly string[], clamp: (line: string) => string): string[] {
  return rows.length === 0 ? [""] : rows.map(clamp)
}
