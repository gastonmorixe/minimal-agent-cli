/**
 * Removes the answers of the terminal probe from the input stream, so that an
 * answer never shows as typed text in the prompt.
 *
 * The probe asks for OSC 7501 support, the terminal name (XTVERSION) and the
 * device attributes (DA1). Terminals answer in order, so the DA1 answer is the
 * fence: after it, the filter passes all bytes unchanged.
 *
 * Only a complete answer of {@link MAX_REPLY_BYTES} or less is removed. An
 * answer can be cut between two reads, so the filter holds a partial answer
 * for a short time ({@link HOLD_RULES}). Paste text is never changed or held.
 *
 * Known limit: the hold of a lone ESC (50 ms) comes before the ESC wait of the
 * editor (20 ms). So until the DA1 answer, or for the first 2 s with no DA1
 * answer, a key that comes about 25 to 65 ms after ESC joins that ESC.
 * With `hi` in the prompt, then ESC and the key:
 * - `x`: the prompt is `hi`, not `hix`;
 * - Enter: `hi` and a new line, and no submit;
 * - Arrow up: the prompt is `hi[A`.
 * A shorter hold makes this window smaller, but more cut answers then show as
 * typed text.
 *
 * @module ui/terminal/reply-filter
 */

import { PASTE_IDLE_TIMEOUT_MS } from "../../editor/key-dispatch.ts"
import {
  BRACKETED_PASTE_END as PASTE_END,
  BRACKETED_PASTE_START as PASTE_START,
} from "../../editor/types.ts"
import type { ProbeReply } from "./probe-types.ts"

const ESC = "\x1b"

/** The maximum size of one answer, in UTF-8 bytes. */
const MAX_REPLY_BYTES = 512
/** A lone ESC is held only for this time after the start. */
const LONE_ESC_WINDOW_MS = 2_000

/** One row of the hold table: what to do with a partial answer. */
interface HoldRule {
  pattern: RegExp
  ms: number
  /** After the hold: true drops the bytes, false gives them to the editor. */
  drop: boolean
}

const LONE_ESC: HoldRule = { pattern: /^\x1b$/, ms: 50, drop: false }

/**
 * A user can type each row with `drop: false`: with Option as Meta, Option+]
 * gives `ESC ]`. Nobody types the full start of an answer, and the editor
 * shows nothing for `CSI ?`, so only the last row is dropped.
 */
const HOLD_RULES: readonly HoldRule[] = [
  LONE_ESC,
  { pattern: /^\x1b(?:\]7?|P|\[)$/, ms: 50, drop: false },
  { pattern: /^\x1b(?:\]75(?:0(?:1;?)?)?|P>)$/, ms: 2_000, drop: false },
  {
    pattern: /^\x1b(?:\]7501;\?[^\x00-\x1f\x7f]*\x1b?|P>\|[^\x00-\x1f\x7f]*\x1b?|\[\?[\d;]*)$/,
    ms: 2_000,
    drop: true,
  },
]

const STATUS_RE = /^\x1b\]7501;(\?[^\x00-\x1f\x7f]*)(?:\x07|\x1b\\)/
const NAME_RE = /^\x1bP>\|([^\x00-\x1f\x7f]*)\x1b\\/
const FENCE_RE = /^\x1b\[\?[\d;]*c/

/** The timer functions of the filter. A test can give its own clock. */
export interface ReplyFilterTimers {
  setTimeout(cb: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setImmediate(cb: () => void): unknown
  clearImmediate(handle: unknown): void
}

const REAL_TIMERS: ReplyFilterTimers = {
  setTimeout: (cb, ms) => {
    const timer = setTimeout(cb, ms)
    timer.unref()
    return timer
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setImmediate: (cb) => setImmediate(cb),
  clearImmediate: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
}

/** Options of {@link createReplyFilter}. */
export interface ReplyFilterOptions {
  onReply: (r: ProbeReply) => void
  timers?: ReplyFilterTimers
}

type DataListener = (chunk: string | Buffer) => void
/** One result of a read, in the order of the input. */
type Part = { text: string } | { reply: ProbeReply }

function isShortEnough(text: string): boolean {
  return Buffer.byteLength(text) <= MAX_REPLY_BYTES
}

/** The complete answer at the start of `text`, or null. */
function parseReply(text: string): { reply: ProbeReply; length: number } | null {
  const status = STATUS_RE.exec(text)
  const name = status ? null : NAME_RE.exec(text)
  const match = status ?? name ?? FENCE_RE.exec(text)
  if (!match || !isShortEnough(match[0])) return null
  const body = match[1] ?? ""
  const reply: ProbeReply = status
    ? { kind: "status", payload: body }
    : name
      ? { kind: "name", text: body }
      : { kind: "fence" }
  return { reply, length: match[0].length }
}

class ReplyFilter {
  private readonly listeners = new Set<DataListener>()
  /** True after the DA1 answer: pass all bytes. */
  private done = false
  private loneEscWindow = true
  private windowTimer: unknown = null
  /** The partial answer that the editor does not have yet, and its row. */
  private held = ""
  private rule: HoldRule | null = null
  private holdTimer: unknown = null
  private releaseStep: unknown = null
  private paste = false
  private pasteTimer: unknown = null
  /**
   * The start of a paste marker at the end of the last read. The editor has
   * these bytes already. The next read can complete the marker.
   */
  private markerTail = ""

  constructor(
    private readonly stdin: NodeJS.ReadStream,
    private readonly onReply: (r: ProbeReply) => void,
    private readonly timers: ReplyFilterTimers,
  ) {}

  add(listener: DataListener): void {
    this.listeners.add(listener)
    if (this.listeners.size > 1) return
    this.stdin.on("data", this.onData)
    if (this.done || !this.loneEscWindow) return
    this.windowTimer = this.timers.setTimeout(() => {
      this.windowTimer = null
      this.loneEscWindow = false
    }, LONE_ESC_WINDOW_MS)
  }

  remove(listener: DataListener): void {
    if (!this.listeners.delete(listener) || this.listeners.size > 0) return
    this.stdin.off("data", this.onData)
    this.reset()
  }

  /** Stop all timers and forget the state between two reads. */
  private reset(): void {
    if (this.windowTimer !== null) this.timers.clearTimeout(this.windowTimer)
    this.windowTimer = null
    this.stopHold()
    this.stopPasteTimer()
    this.held = ""
    this.rule = null
    this.paste = false
    this.markerTail = ""
  }

  private readonly onData: DataListener = (chunk) => {
    if (this.done) {
      this.emit(chunk)
      return
    }
    const parts = this.read(typeof chunk === "string" ? chunk : chunk.toString("utf8"))
    for (const part of parts) {
      // A listener can stop the editor: `exit` in a submitted line, for example.
      if (this.listeners.size === 0) return
      if ("reply" in part) this.onReply(part.reply)
      else this.emit(part.text)
    }
  }

  private emit(chunk: string | Buffer): void {
    for (const listener of this.listeners) listener(chunk)
  }

  /**
   * Split one read into text and answers, and start the timers. Text before
   * and after an answer stays apart: joined text changes an Enter into a new
   * line.
   */
  private read(input: string): Part[] {
    const text = this.held + input
    const parts: Part[] = []
    let hold: HoldRule | null = null
    /** The start of the bytes that are not in `parts` yet. */
    let from = 0
    let pos = this.paste ? 0 : this.continuePasteStart(text)
    while (pos < text.length) {
      if (this.paste) {
        pos = this.findPasteEnd(text, pos)
        continue
      }
      const esc = text.indexOf(ESC, pos)
      if (esc === -1) break
      const rest = text.slice(esc, esc + MAX_REPLY_BYTES + 1)
      if (rest.startsWith(PASTE_START)) {
        this.paste = true
        pos = esc + PASTE_START.length
        continue
      }
      const found = parseReply(rest)
      if (found) {
        if (esc > from) parts.push({ text: text.slice(from, esc) })
        parts.push({ reply: found.reply })
        from = pos = esc + found.length
        if (found.reply.kind !== "fence") continue
        this.done = true
        break
      }
      if (esc + rest.length === text.length) {
        hold = this.holdRule(rest)
        if (hold) {
          if (esc > from) parts.push({ text: text.slice(from, esc) })
          from = esc
          break
        }
        if (PASTE_START.startsWith(rest)) this.markerTail = rest
      }
      pos = esc + 1
    }
    if (this.done) this.reset()
    else {
      this.updateHold(hold, hold ? text.slice(from) : "", parts.length === 0)
      this.updatePasteTimer()
    }
    if (!hold && from < text.length) parts.push({ text: text.slice(from) })
    return parts
  }

  private holdRule(partial: string): HoldRule | null {
    // A partial answer of the maximum size cannot become an answer.
    if (Buffer.byteLength(partial) >= MAX_REPLY_BYTES) return null
    const rule = HOLD_RULES.find((r) => r.pattern.test(partial)) ?? null
    return rule === LONE_ESC && !this.loneEscWindow ? null : rule
  }

  /**
   * Keep the timer when the same bytes stay in the same row, so that more
   * input cannot make a hold longer.
   */
  private updateHold(rule: HoldRule | null, held: string, sameStart: boolean): void {
    const keepTimer = sameStart && rule !== null && rule === this.rule && this.holdTimer !== null
    this.rule = rule
    this.held = held
    if (keepTimer) return
    this.stopHold()
    if (!rule) return
    this.holdTimer = this.timers.setTimeout(() => {
      this.holdTimer = null
      this.releaseAfterNextRead()
    }, rule.ms)
  }

  /**
   * When the event loop was blocked, the timer can run before a read that
   * waits already. Two steps let that read occur, and `updateHold` then
   * cancels the release.
   */
  private releaseAfterNextRead(): void {
    this.releaseStep = this.timers.setImmediate(() => {
      this.releaseStep = this.timers.setImmediate(() => {
        this.releaseStep = null
        this.release()
      })
    })
  }

  private release(): void {
    const { held, rule } = this
    this.held = ""
    this.rule = null
    if (!rule || rule.drop) return
    if (PASTE_START.startsWith(held)) this.markerTail = held
    this.emit(held)
  }

  private stopHold(): void {
    if (this.holdTimer !== null) this.timers.clearTimeout(this.holdTimer)
    if (this.releaseStep !== null) this.timers.clearImmediate(this.releaseStep)
    this.holdTimer = null
    this.releaseStep = null
  }

  /** Complete a start marker that the last read cut. Gives the next position. */
  private continuePasteStart(text: string): number {
    const tail = this.markerTail
    if (tail === "") return 0
    const joined = tail + text
    this.markerTail = ""
    if (joined.startsWith(PASTE_START)) {
      this.paste = true
      return PASTE_START.length - tail.length
    }
    if (!PASTE_START.startsWith(joined)) return 0
    this.markerTail = joined
    return text.length
  }

  /** The position after the end marker, or the end of the text. */
  private findPasteEnd(text: string, pos: number): number {
    const tail = this.markerTail
    const joined = tail + text.slice(pos)
    this.markerTail = ""
    const end = joined.indexOf(PASTE_END)
    if (end !== -1) {
      this.paste = false
      return pos + end + PASTE_END.length - tail.length
    }
    const lastEsc = joined.lastIndexOf(ESC)
    if (lastEsc !== -1 && PASTE_END.startsWith(joined.slice(lastEsc))) {
      this.markerTail = joined.slice(lastEsc)
    }
    return text.length
  }

  private updatePasteTimer(): void {
    this.stopPasteTimer()
    if (!this.paste) return
    this.pasteTimer = this.timers.setTimeout(() => {
      this.pasteTimer = null
      this.paste = false
      this.markerTail = ""
    }, PASTE_IDLE_TIMEOUT_MS)
  }

  private stopPasteTimer(): void {
    if (this.pasteTimer !== null) this.timers.clearTimeout(this.pasteTimer)
    this.pasteTimer = null
  }
}

/**
 * Wrap `stdin` for the `EditorController`. The result has only the members
 * that the editor uses. It listens on the real `stdin`, because
 * `repl-live-area.ts` emits typed bytes there.
 */
export function createReplyFilter(
  stdin: NodeJS.ReadStream,
  opts: ReplyFilterOptions,
): NodeJS.ReadStream {
  const filter = new ReplyFilter(stdin, opts.onReply, opts.timers ?? REAL_TIMERS)
  const input = {
    get isTTY() {
      return stdin.isTTY
    },
    setEncoding(encoding: BufferEncoding) {
      stdin.setEncoding(encoding)
      return input
    },
    resume() {
      stdin.resume()
      return input
    },
    pause() {
      stdin.pause()
      return input
    },
    setRawMode(mode: boolean) {
      stdin.setRawMode(mode)
      return input
    },
    on(event: string, listener: DataListener) {
      if (event === "data") filter.add(listener)
      else stdin.on(event, listener)
      return input
    },
    off(event: string, listener: DataListener) {
      if (event === "data") filter.remove(listener)
      else stdin.off(event, listener)
      return input
    },
  }
  return input as unknown as NodeJS.ReadStream
}
