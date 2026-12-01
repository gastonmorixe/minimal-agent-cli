/**
 * Insert pasted or clipboard text into the editor buffer: the paste hook
 * chain, the Ctrl+V clipboard flow and the literal-text insert. Moved out of
 * `key-dispatch.ts` to keep that file under its `max-lines` budget. No
 * behavior change.
 *
 * @module editor/paste-insert
 */

import type { EditorBuffer } from "../input/editor-buffer.ts"
import { isPrintableChar } from "../input/key-codec.ts"
import type { PasteHookRegistry, PasteSource } from "../paste/paste-hooks.ts"
import type { AsyncPasteRunner } from "./async-paste-runner.ts"

/** The editor slice that the paste insert reads. */
export interface PasteInsertHost {
  readonly buf: EditorBuffer
  /** The paste hook chain (`paste/paste-hooks.ts`). */
  pasteHooks(): PasteHookRegistry
  /** The clipboard text for Ctrl+V, or `null` (nothing to paste). */
  clipboardPasteText(): string | null
}

/**
 * Insert text as typed literal text: printables and TAB, with CR, LF, CRLF
 * and LFCR as one newline each. Control bytes (ESC, C0) are dropped. True
 * when the buffer changed.
 */
export function insertLiteral(buf: EditorBuffer, text: string): boolean {
  let changed = false
  let run = ""
  const flush = () => {
    if (!run) return
    buf.insert(run)
    run = ""
    changed = true
  }
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)
    if (cp === undefined) break
    const ch = String.fromCodePoint(cp)
    i += ch.length
    if (ch === "\r" || ch === "\n") {
      flush()
      if (i < text.length) {
        const next = text[i]
        if ((ch === "\r" && next === "\n") || (ch === "\n" && next === "\r")) {
          i += 1
        }
      }
      buf.newline()
      changed = true
      continue
    }
    if (ch === "\t" || isPrintableChar(ch)) run += ch
  }
  flush()
  return changed
}

/**
 * Run the paste chain on one whole paste. An `insert` replaces the text. A
 * `defer` (J2) runs on the async runner only when the text is blank (the
 * Ghostty image-only paste) and `allowDefer` is set; the blank text still
 * goes in. With no outcome, the text goes in as sanitized literal text.
 */
export function insertPasted(
  host: PasteInsertHost,
  asyncPaste: AsyncPasteRunner,
  text: string,
  source: PasteSource,
  allowDefer = true,
): boolean {
  const hooks = host.pasteHooks()
  const out = hooks.run(hooks.event(text, source))
  if (out?.kind === "insert") return insertLiteral(host.buf, out.text)
  if (out?.kind === "defer" && allowDefer && !/\S/.test(text)) asyncPaste.run(out.run)
  return insertLiteral(host.buf, text)
}

/**
 * Ctrl+V, in this order (W-2):
 * 1. The chain on "" (source "clipboard"): a sync `insert` (the Linux sync
 *    clipboard image) ends the flow. A `defer` is not run here.
 * 2. The clipboard text. When it is not empty, the chain runs on it: an
 *    `insert` wins, else the literal text. A `defer` is not run.
 * 3. When the text is empty or null: the `defer` of step 1 (the media
 *    hook's async clipboard image read) runs.
 */
export function clipboardPaste(host: PasteInsertHost, asyncPaste: AsyncPasteRunner): boolean {
  const hooks = host.pasteHooks()
  const first = hooks.run(hooks.event("", "clipboard"))
  if (first?.kind === "insert") return insertLiteral(host.buf, first.text)
  const text = host.clipboardPasteText()
  if (text != null && text.length > 0)
    return insertPasted(host, asyncPaste, text, "clipboard", false)
  if (first?.kind === "defer") asyncPaste.run(first.run)
  return false
}
