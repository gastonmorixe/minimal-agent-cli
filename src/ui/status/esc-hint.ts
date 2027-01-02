/**
 * The hint block of the status bar after the first `Esc`. The block shows for
 * a short time as the last block of the bar, and changes no row count.
 *
 * The block keeps no timer. The caller reads {@link EscHint.block} at each
 * paint of the bar, and asks for one paint when the time ends.
 *
 * @module ui/status/esc-hint
 */

import { sanitizePickerText } from "../picker-view.ts"

/** The hint block of one status bar. */
export interface EscHint {
  /** Show `text` for `ms` milliseconds. An empty text or no time clears the block. */
  show(text: string, ms: number): void
  /** The text of the block, or null when no block shows. */
  block(): string | null
}

/**
 * Make the hint block.
 *
 * @param now - The clock, in milliseconds.
 * @returns The block. It shows nothing at the start.
 */
export function createEscHint(now: () => number): EscHint {
  let text = ""
  let until = 0
  return {
    show(next, ms) {
      // The text comes from a plugin: one line, with no control character.
      text = ms > 0 ? sanitizePickerText(next) : ""
      until = text ? now() + ms : 0
    },
    block() {
      if (!text) return null
      if (now() < until) return text
      text = ""
      return null
    },
  }
}
