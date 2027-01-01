/**
 * Find each OSC sequence, terminal query and title stack operation in a byte
 * log, for example the output of the CLI in a PTY.
 *
 * All offsets are positions in the decoded text, so records of different lists
 * can be put in order.
 *
 * @module test-utils/osc-recorder
 */

/** One complete OSC sequence. */
export interface OscRecord {
  /** The number before the first `;`, or null if there is none. */
  code: number | null
  /** The text after the first `;`. */
  payload: string
  end: "ST" | "BEL"
  offset: number
}

/** A sequence that asks the terminal for a reply. */
export interface QueryRecord {
  /** `status`: OSC 7501 `?`. `name`: XTVERSION. `fence`: DA1. */
  name: "status" | "name" | "fence"
  offset: number
}

/** `CSI 22` saves the title, `CSI 23` restores it. */
export interface TitleStackRecord {
  op: "save" | "restore"
  /** 0: the title of the tab and the window. 2: only of the window. */
  code: 0 | 2
  offset: number
}

/** All records of one log, in the order of the log. */
export interface OscLog {
  osc: OscRecord[]
  queries: QueryRecord[]
  titleStack: TitleStackRecord[]
  /** OSC sequences with no terminator: the log ended, or another ESC came. */
  broken: { text: string; offset: number }[]
}

const SEQUENCE = /\x1b(?:\]([^\x07\x1b]*)(\x07|\x1b\\)?|\[([0-?]*)([ -/]*)([@-~]))/g

/** Read a complete log. Run it again on the full log when more bytes come. */
export function recordOsc(log: string | Uint8Array): OscLog {
  const text = typeof log === "string" ? log : new TextDecoder().decode(log)
  const out: OscLog = { osc: [], queries: [], titleStack: [], broken: [] }
  for (const match of text.matchAll(SEQUENCE)) {
    const offset = match.index
    const [raw, body, end, params, intermediates, final] = match
    if (body === undefined) {
      if (intermediates !== "") continue
      if (final === "c" && (params === "" || params === "0")) {
        out.queries.push({ name: "fence", offset })
      } else if (final === "q" && (params === ">" || params === ">0")) {
        out.queries.push({ name: "name", offset })
      } else if (final === "t" && /^2[23];[02]$/.test(params ?? "")) {
        out.titleStack.push({
          op: params?.startsWith("22") ? "save" : "restore",
          code: params?.endsWith("0") ? 0 : 2,
          offset,
        })
      }
      continue
    }
    if (end === undefined) {
      out.broken.push({ text: raw, offset })
      continue
    }
    const split = body.indexOf(";")
    const head = split === -1 ? body : body.slice(0, split)
    const code = /^[0-9]+$/.test(head) ? Number(head) : null
    const payload = split === -1 ? "" : body.slice(split + 1)
    out.osc.push({ code, payload, end: end === "\x07" ? "BEL" : "ST", offset })
    if (code === 7501 && payload.startsWith("?")) out.queries.push({ name: "status", offset })
  }
  return out
}

/** The payloads of one OSC code, in order. */
export function oscPayloads(log: OscLog, code: number): string[] {
  return log.osc.filter((record) => record.code === code).map((record) => record.payload)
}
