/**
 * Lossless shell lexer for the command layout engine.
 *
 * The lexer cuts a shell command into tokens. The token texts joined give
 * the source back, byte for byte. It never throws: an unbalanced quote or
 * paren runs to the end of the input and stays one token.
 *
 * It is not a full shell parser. It knows enough to keep quotes, `$( )`,
 * backticks, `${ }` and heredoc bodies in one piece, and to find the
 * operators that the layout breaks at.
 *
 * @module cli/shell-layout/lex
 */

/** The kind of a lexer token. */
export type TokKind =
  | "word"
  | "space"
  | "newline"
  | "cont"
  | "op"
  | "redir"
  | "heredoc"
  | "body"
  | "open"
  | "close"
  | "comment"

/** The kind of one part of a word. */
export type PartKind = "plain" | "sq" | "dq" | "ansi" | "sub" | "bt" | "brace" | "arith"

/** One part of a word token, as a `[start, end)` range in the lexed text. */
export type Part = {
  /** What the part is. */
  kind: PartKind
  /** First index of the part. */
  start: number
  /** Index after the last character of the part. */
  end: number
}

/** One token. `raw` is the lexed text slice, `text` is the display text. */
export type Tok = {
  /** What the token is. */
  kind: TokKind
  /** The slice of the lexed text. */
  raw: string
  /** The text to show. Equal to `raw` unless the token comes from a decoded payload. */
  text: string
  /** First index in the lexed text. */
  start: number
  /** Index after the last character in the lexed text. */
  end: number
  /** Quote and substitution parts, for word tokens only. */
  parts?: Part[]
}

/** Deepest nesting of `$( )`, quotes and braces that the scanner follows. */
const MAX_SCAN_DEPTH = 64

const isBlank = (c: string): boolean =>
  c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v"

/** Characters that end a plain word. */
const isMeta = (c: string): boolean =>
  c === " " ||
  c === "\t" ||
  c === "\r" ||
  c === "\n" ||
  c === ";" ||
  c === "&" ||
  c === "|" ||
  c === "<" ||
  c === ">" ||
  c === "(" ||
  c === ")"

const isDigit = (c: string): boolean => c >= "0" && c <= "9"

/**
 * Skip a single-quoted region.
 *
 * @param s - The text.
 * @param i - Index of the opening `'`.
 * @returns Index after the closing `'`, or the text length.
 */
export function scanSingle(s: string, i: number): number {
  const close = s.indexOf("'", i + 1)
  return close < 0 ? s.length : close + 1
}

/**
 * Skip an ANSI-C quoted region `$'...'`, where `\'` does not close it.
 *
 * @param s - The text.
 * @param i - Index of the `'` after `$`.
 * @returns Index after the closing `'`, or the text length.
 */
export function scanAnsi(s: string, i: number): number {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === "\\") j += 2
    else if (c === "'") return j + 1
    else j++
  }
  return s.length
}

/**
 * Skip a backtick command substitution.
 *
 * @param s - The text.
 * @param i - Index of the opening backtick.
 * @returns Index after the closing backtick, or the text length.
 */
function scanBacktick(s: string, i: number): number {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === "\\") j += 2
    else if (c === "`") return j + 1
    else j++
  }
  return s.length
}

/**
 * Skip a double-quoted region, with escapes and nested substitutions.
 *
 * @param s - The text.
 * @param i - Index of the opening `"`.
 * @param depth - Nesting depth, to stop deep recursion.
 * @returns Index after the closing `"`, or the text length.
 */
export function scanDouble(s: string, i: number, depth = 0): number {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === "\\") j += 2
    else if (c === '"') return j + 1
    else if (c === "`") j = scanBacktick(s, j)
    else if (c === "$" && depth < MAX_SCAN_DEPTH && s[j + 1] === "(")
      j = scanParen(s, j + 1, depth + 1)
    else if (c === "$" && depth < MAX_SCAN_DEPTH && s[j + 1] === "{")
      j = scanBrace(s, j + 1, depth + 1)
    else j++
  }
  return s.length
}

/**
 * Skip a balanced `( ... )` region, with quotes inside.
 *
 * @param s - The text.
 * @param i - Index of the opening `(`.
 * @param depth - Nesting depth, to stop deep recursion.
 * @returns Index after the matching `)`, or the text length.
 */
export function scanParen(s: string, i: number, depth = 0): number {
  let level = 1
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === "\\") j += 2
    else if (c === "'") j = scanSingle(s, j)
    else if (c === '"') j = depth < MAX_SCAN_DEPTH ? scanDouble(s, j, depth + 1) : j + 1
    else if (c === "`") j = scanBacktick(s, j)
    else if (c === "(") {
      level++
      j++
    } else if (c === ")") {
      level--
      j++
      if (level === 0) return j
    } else j++
  }
  return s.length
}

/**
 * Skip a balanced `{ ... }` region of a parameter expansion.
 *
 * @param s - The text.
 * @param i - Index of the opening `{`.
 * @param depth - Nesting depth, to stop deep recursion.
 * @returns Index after the matching `}`, or the text length.
 */
function scanBrace(s: string, i: number, depth: number): number {
  let level = 1
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === "\\") j += 2
    else if (c === "'") j = scanSingle(s, j)
    else if (c === '"') j = depth < MAX_SCAN_DEPTH ? scanDouble(s, j, depth + 1) : j + 1
    else if (c === "{") {
      level++
      j++
    } else if (c === "}") {
      level--
      j++
      if (level === 0) return j
    } else if (c === "\n") return j
    else j++
  }
  return s.length
}

/**
 * Scan one word from index `i`.
 *
 * @param s - The text.
 * @param i - Start index of the word.
 * @returns The end index and the parts of the word.
 */
export function scanWord(s: string, i: number): { end: number; parts: Part[] } {
  const parts: Part[] = []
  let plainStart = -1
  const flush = (j: number): void => {
    if (plainStart >= 0 && j > plainStart) parts.push({ kind: "plain", start: plainStart, end: j })
    plainStart = -1
  }
  const add = (kind: PartKind, start: number, end: number): number => {
    flush(start)
    parts.push({ kind, start, end })
    return end
  }
  let j = i
  while (j < s.length) {
    const c = s[j] ?? ""
    const next = s[j + 1] ?? ""
    if ((c === "<" || c === ">") && next === "(" && j === i) {
      j = add("sub", j, scanParen(s, j + 1))
      continue
    }
    if (c === "(" && j > i && (s[j - 1] === "=" || s[j - 1] === "@" || s[j - 1] === "?")) {
      j = add("sub", j, scanParen(s, j))
      continue
    }
    if (isMeta(c)) break
    if (c === "\\") {
      if (plainStart < 0) plainStart = j
      j = Math.min(s.length, j + 2)
    } else if (c === "'") j = add("sq", j, scanSingle(s, j))
    else if (c === '"') j = add("dq", j, scanDouble(s, j))
    else if (c === "`") j = add("bt", j, scanBacktick(s, j))
    else if (c === "$" && next === "'") j = add("ansi", j, scanAnsi(s, j + 1))
    else if (c === "$" && next === '"') j = add("dq", j, scanDouble(s, j + 1))
    else if (c === "$" && next === "(")
      j = add(s[j + 2] === "(" ? "arith" : "sub", j, scanParen(s, j + 1))
    else if (c === "$" && next === "{") j = add("brace", j, scanBrace(s, j + 1, 0))
    else {
      if (plainStart < 0) plainStart = j
      j++
    }
  }
  flush(j)
  return { end: Math.max(j, i + 1), parts }
}

/**
 * Read the end index of a redirection operator at `i`.
 *
 * @param s - The text.
 * @param i - Index of `<`, `>`, or `&` before `>`.
 * @returns The end index and whether the operator opens a heredoc.
 */
function scanRedirOp(s: string, i: number): { end: number; heredoc: boolean; strip: boolean } {
  const c = s[i]
  const n1 = s[i + 1]
  const n2 = s[i + 2]
  if (c === "&") return { end: n2 === ">" ? i + 3 : i + 2, heredoc: false, strip: false }
  if (c === "<") {
    if (n1 === "<" && n2 === "<") return { end: i + 3, heredoc: false, strip: false }
    if (n1 === "<" && n2 === "-") return { end: i + 3, heredoc: true, strip: true }
    if (n1 === "<") return { end: i + 2, heredoc: true, strip: false }
    if (n1 === ">") return { end: i + 2, heredoc: false, strip: false }
  }
  if (c === ">" && (n1 === ">" || n1 === "|")) return { end: i + 2, heredoc: false, strip: false }
  if (n1 === "&") {
    let j = i + 2
    while (j < s.length && isDigit(s[j] ?? "")) j++
    if (s[j] === "-") j++
    return { end: j, heredoc: false, strip: false }
  }
  return { end: i + 1, heredoc: false, strip: false }
}

/** Remove the quotes and escapes from a heredoc delimiter word. */
const delimiterValue = (word: string): string => word.replace(/\\(.)/g, "$1").replace(/["']/g, "")

/** A heredoc whose body is still to read. */
type PendingHeredoc = { delim: string; strip: boolean }

/**
 * Read heredoc bodies after a newline.
 *
 * @param s - The text.
 * @param at - Index of the first character after the newline.
 * @param pending - The heredocs opened on the line, in order.
 * @param out - The token list to push to.
 * @returns The index after the last body.
 */
function readBodies(s: string, at: number, pending: PendingHeredoc[], out: Tok[]): number {
  let p = at
  for (let h = 0; h < pending.length && p < s.length; h++) {
    const doc = pending[h]
    if (doc === undefined) break
    const start = p
    let end = s.length
    while (p < s.length) {
      const nl = s.indexOf("\n", p)
      const lineEnd = nl < 0 ? s.length : nl
      let line = s.slice(p, lineEnd)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      if (doc.strip) line = line.replace(/^\t+/, "")
      if (line === doc.delim) {
        end = lineEnd
        break
      }
      p = nl < 0 ? s.length : nl + 1
    }
    p = end
    out.push({ kind: "body", raw: s.slice(start, end), text: s.slice(start, end), start, end })
    if (h < pending.length - 1 && s[p] === "\n") {
      out.push({ kind: "newline", raw: "\n", text: "\n", start: p, end: p + 1 })
      p++
    }
  }
  return p
}

/**
 * Cut a shell command into lossless tokens.
 *
 * @param s - The command text.
 * @returns Tokens whose `raw` texts joined equal `s`.
 *
 * @example
 * ```ts
 * lex("a && b").map((t) => t.raw) // ["a", " ", "&&", " ", "b"]
 * ```
 */
export function lex(s: string): Tok[] {
  const out: Tok[] = []
  let pending: PendingHeredoc[] = []
  const push = (kind: TokKind, start: number, end: number, parts?: Part[]): number => {
    const raw = s.slice(start, end)
    out.push(
      parts ? { kind, raw, text: raw, start, end, parts } : { kind, raw, text: raw, start, end },
    )
    return end
  }
  let i = 0
  while (i < s.length) {
    const c = s[i] ?? ""
    const n1 = s[i + 1] ?? ""
    if (isBlank(c)) {
      let j = i + 1
      while (j < s.length && isBlank(s[j] ?? "")) j++
      i = push("space", i, j)
    } else if (c === "\n") {
      i = push("newline", i, i + 1)
      if (pending.length > 0) {
        i = readBodies(s, i, pending, out)
        pending = []
      }
    } else if (c === "\\" && n1 === "\n") i = push("cont", i, i + 2)
    else if (c === "#") {
      const nl = s.indexOf("\n", i)
      i = push("comment", i, nl < 0 ? s.length : nl)
    } else if (c === "&" && n1 === ">") i = push("redir", i, scanRedirOp(s, i).end)
    else if (c === "&" || c === "|" || c === ";") i = push("op", i, i + opLength(s, i))
    else if ((c === "<" || c === ">") && n1 !== "(") i = lexRedir(s, i, i, push, pending)
    else if (isDigit(c) && redirAfterDigits(s, i) >= 0)
      i = lexRedir(s, i, redirAfterDigits(s, i), push, pending)
    else if (c === "(" && n1 !== "(") i = push("open", i, i + 1)
    else if (c === ")") i = push("close", i, i + 1)
    else {
      const w = scanWord(s, i)
      i = push("word", i, w.end, w.parts)
    }
  }
  return out
}

/** Length of the control operator at `i`. */
function opLength(s: string, i: number): number {
  const c = s[i]
  const n1 = s[i + 1]
  if (c === "&") return n1 === "&" ? 2 : 1
  if (c === "|") return n1 === "|" || n1 === "&" ? 2 : 1
  if (n1 === ";") return s[i + 2] === "&" ? 3 : 2
  return n1 === "&" ? 2 : 1
}

/** Index of `<` or `>` after a run of digits at `i`, or -1. */
function redirAfterDigits(s: string, i: number): number {
  let j = i
  while (j < s.length && isDigit(s[j] ?? "")) j++
  const c = s[j]
  if ((c === "<" || c === ">") && s[j + 1] !== "(") return j
  return -1
}

/** Lex a redirection (and a heredoc delimiter) that starts at `start`, operator at `op`. */
function lexRedir(
  s: string,
  start: number,
  op: number,
  push: (kind: TokKind, start: number, end: number) => number,
  pending: PendingHeredoc[],
): number {
  const r = scanRedirOp(s, op)
  if (!r.heredoc) return push("redir", start, r.end)
  let j = r.end
  while (j < s.length && (s[j] === " " || s[j] === "\t")) j++
  if (j >= s.length || isMeta(s[j] ?? "")) return push("redir", start, r.end)
  const w = scanWord(s, j)
  pending.push({ delim: delimiterValue(s.slice(j, w.end)), strip: r.strip })
  return push("heredoc", start, w.end)
}
