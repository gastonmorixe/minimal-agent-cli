/**
 * Small shell tree for the layout engine: lists, and-or chains, pipelines,
 * simple commands and compound commands. Payload words of runner commands
 * hold a parsed body.
 *
 * Every node keeps its `[a, b)` range in the top source, so the printer can
 * print a node flat as the exact source text. Display text always comes from
 * the top source, so a decoded payload stays lossless.
 *
 * @module cli/shell-layout/tree
 */

import { lex, type Tok } from "./lex"
import { findPayload, unquote } from "./payload"

/** A highlight range in the top source. */
export type Hl = { start: number; end: number; kind: "op" | "keyword" }

/** One word of a command row. `nl` is a source line continuation, `pay` a payload. */
export type Word = {
  /** Word kind. */
  t: "w" | "nl" | "pay"
  /** Display text. */
  text: string
  /** True when the word touches the word before it in the source. */
  glue: boolean
  /** Highlight kind. */
  kind?: "op" | "keyword"
  /** Payload open quote text. */
  open?: string
  /** Payload close quote text. */
  close?: string
  /** Payload body. */
  body?: ListNode
}

type Base = { a: number; b: number }
/** A list of and-or chains with their separators. */
export type ListNode = Base & { t: "list"; items: { node: Node; sep: Word | null }[] }
/** An and-or chain or a pipeline. */
export type ChainNode = Base & { t: "chain"; first: Node; rest: { op: Word; node: Node }[] }
/** A simple command. */
export type CmdNode = Base & { t: "cmd"; words: Word[] }
/** A compound command: head rows, each with an indented body. */
export type CompNode = Base & { t: "comp"; parts: { head: Word[]; body: ListNode | null }[] }
/** Verbatim lines (a heredoc body). */
export type VerbNode = Base & { t: "verb"; text: string }
/** Any tree node. */
export type Node = ListNode | ChainNode | CmdNode | CompNode | VerbNode

/** Parse output: the root list and the highlight ranges. */
export type Parsed = { root: ListNode; hl: Hl[] }

const KEYWORDS = new Set([
  "for",
  "select",
  "in",
  "do",
  "done",
  "while",
  "until",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "case",
  "esac",
  "{",
  "}",
])
const SEPS = new Set([";", "&", ";;", ";&", ";;&"])
const CHAIN_OPS = new Set(["&&", "||"])
const PIPE_OPS = new Set(["|", "|&"])
const NONE = new Set<string>()
const MAX_DEPTH = 3

type Ctx = { top: string; hl: Hl[] }

class Parser {
  private i = 0
  private parens = 0
  private readonly toks: Tok[]
  private readonly pos: (k: number) => number

  constructor(
    s: string,
    m: number[] | null,
    private readonly ctx: Ctx,
    private readonly depth: number,
  ) {
    this.pos = m ? (k) => m[k] ?? ctx.top.length : (k) => k
    this.toks = lex(s)
    for (const t of this.toks) t.text = ctx.top.slice(this.pos(t.start), this.pos(t.end))
  }

  /** Parse all tokens. Stray stop tokens become one-word commands. */
  parseAll(): ListNode {
    const items: ListNode["items"] = []
    while (this.i < this.toks.length) {
      const list = this.list(NONE, false)
      items.push(...list.items)
      const t = this.toks[this.i]
      if (t) {
        items.push({ node: this.cmdOf([this.word(t, false)], t), sep: null })
        this.i++
      }
    }
    return this.mkList(items)
  }

  private mkList(items: ListNode["items"]): ListNode {
    const first = items[0]?.node
    const last = items[items.length - 1]
    const b = last ? Math.max(last.node.b, last.sep ? this.endOf(last.sep) : 0) : 0
    return { t: "list", a: first ? first.a : 0, b, items }
  }

  private readonly sepEnd = new WeakMap<Word, number>()
  private endOf(w: Word): number {
    return this.sepEnd.get(w) ?? 0
  }

  private cmdOf(words: Word[], t: Tok): CmdNode {
    return { t: "cmd", a: this.pos(t.start), b: this.pos(t.end), words }
  }

  private word(t: Tok, glue: boolean, kind?: "op" | "keyword"): Word {
    if (kind) this.ctx.hl.push({ start: this.pos(t.start), end: this.pos(t.end), kind })
    const w: Word = kind ? { t: "w", text: t.text, glue, kind } : { t: "w", text: t.text, glue }
    this.sepEnd.set(w, this.pos(t.end))
    return w
  }

  private glued(): boolean {
    const prev = this.toks[this.i - 1]
    return prev !== undefined && prev.kind !== "space" && prev.kind !== "newline"
  }

  private skip(newlines: boolean): void {
    for (;;) {
      const t = this.toks[this.i]
      if (!t || !(t.kind === "space" || (newlines && t.kind === "newline"))) return
      this.i++
    }
  }

  private isStop(t: Tok, stop: Set<string>, inParen: boolean): boolean {
    return (t.kind === "word" && stop.has(t.raw)) || (t.kind === "close" && inParen)
  }

  private list(stop: Set<string>, inParen: boolean): ListNode {
    const items: ListNode["items"] = []
    for (;;) {
      this.skip(true)
      const t = this.toks[this.i]
      if (!t || this.isStop(t, stop, inParen)) break
      const before = this.i
      if (t.kind === "body") {
        items.push({
          node: { t: "verb", a: this.pos(t.start), b: this.pos(t.end), text: t.text },
          sep: null,
        })
        this.i++
        continue
      }
      if ((t.kind === "op" && SEPS.has(t.raw)) || t.kind === "cont") {
        const w = this.word(t, false, t.kind === "op" ? "op" : undefined)
        const last = items[items.length - 1]
        if (last && !last.sep) last.sep = w
        else items.push({ node: this.cmdOf([w], t), sep: null })
        this.i++
        continue
      }
      const node = this.andOr(inParen)
      this.skip(false)
      const s = this.toks[this.i]
      let sep: Word | null = null
      if (s && s.kind === "op" && SEPS.has(s.raw)) {
        sep = this.word(s, this.glued(), "op")
        this.i++
      }
      items.push({ node, sep })
      if (this.i === before) {
        items.push({ node: this.cmdOf([this.word(t, false)], t), sep: null })
        this.i++
      }
    }
    return this.mkList(items)
  }

  private chain(ops: Set<string>, unit: () => Node): Node {
    const first = unit()
    const rest: ChainNode["rest"] = []
    for (;;) {
      const save = this.i
      this.skip(false)
      const t = this.toks[this.i]
      if (!t || t.kind !== "op" || !ops.has(t.raw)) {
        this.i = save
        break
      }
      const op = this.word(t, false, "op")
      this.i++
      this.skip(true)
      const nt = this.toks[this.i]
      if (!nt || nt.kind === "op" || nt.kind === "close") {
        rest.push({ op, node: { t: "cmd", a: this.endOf(op), b: this.endOf(op), words: [] } })
        break
      }
      rest.push({ op, node: unit() })
    }
    if (rest.length === 0) return first
    const last = rest[rest.length - 1]
    return {
      t: "chain",
      a: first.a,
      b: Math.max(last?.node.b ?? 0, last ? this.endOf(last.op) : 0),
      first,
      rest,
    }
  }

  private andOr(inParen: boolean): Node {
    return this.chain(CHAIN_OPS, () => this.chain(PIPE_OPS, () => this.unit(inParen)))
  }

  private unit(inParen: boolean): Node {
    this.skip(false)
    const t = this.toks[this.i]
    if (!t) return { t: "cmd", a: this.pos(this.toks[this.i - 1]?.end ?? 0), b: 0, words: [] }
    if (t.kind === "open") return this.compound(t, [{ stop: NONE, paren: true }])
    if (t.kind !== "word") return this.simple(inParen)
    switch (t.raw) {
      case "for":
      case "select":
      case "while":
      case "until":
        return this.compound(t, [{ stop: new Set(["do"]) }, { stop: new Set(["done"]) }])
      case "if":
        return this.ifCmd(t)
      case "case":
        return this.compound(t, [{ stop: new Set(["in"]), raw: true }, { stop: new Set(["esac"]) }])
      case "{":
        return this.compound(t, [{ stop: new Set(["}"]) }])
      default:
        return this.simple(inParen)
    }
  }

  /** Head words from token index `from` up to `this.i`, with spaces and newlines dropped. */
  private flat(from: number): Word[] {
    const out: Word[] = []
    for (let k = from; k < this.i; k++) {
      const t = this.toks[k]
      if (!t || t.kind === "space" || t.kind === "newline") continue
      const prev = this.toks[k - 1]
      const glue =
        k > from && prev !== undefined && prev.kind !== "space" && prev.kind !== "newline"
      const kind =
        t.kind === "op" ? "op" : t.kind === "word" && KEYWORDS.has(t.raw) ? "keyword" : undefined
      out.push(this.word(t, glue, kind))
    }
    return out
  }

  /**
   * Parse a compound command. Each section reads a head up to its stop word,
   * then the next section is the body. The last stop word starts the tail.
   */
  private compound(
    t: Tok,
    secs: { stop: Set<string>; raw?: boolean; paren?: boolean }[],
  ): CompNode {
    const a = this.pos(t.start)
    const parts: CompNode["parts"] = []
    let from = this.i
    this.i++
    const first = secs[0]
    if (first?.paren) {
      this.parens++
      parts.push({ head: this.flat(from), body: this.list(NONE, true) })
      this.parens--
      from = this.i
    } else if (first?.raw) {
      while (
        this.i < this.toks.length &&
        !(this.toks[this.i]?.raw === "in" && this.toks[this.i]?.kind === "word")
      )
        this.i++
      if (this.i < this.toks.length) this.i++
      parts.push({ head: this.flat(from), body: this.list(secs[1]?.stop ?? NONE, false) })
      from = this.i
    } else if (secs.length === 1) {
      parts.push({ head: this.flat(from), body: this.list(first?.stop ?? NONE, false) })
      from = this.i
    } else {
      this.list(first?.stop ?? NONE, false)
      if (this.toks[this.i]) this.i++
      parts.push({ head: this.flat(from), body: this.list(secs[1]?.stop ?? NONE, false) })
      from = this.i
    }
    return this.finish(a, parts, from)
  }

  private ifCmd(t: Tok): CompNode {
    const a = this.pos(t.start)
    const parts: CompNode["parts"] = []
    const arms = new Set(["elif", "else", "fi"])
    let from = this.i
    for (;;) {
      const kw = this.toks[this.i]?.raw
      this.i++
      if (kw === "else") {
        parts.push({ head: this.flat(from), body: this.list(new Set(["fi"]), false) })
      } else {
        this.list(new Set(["then"]), false)
        if (this.toks[this.i]) this.i++
        parts.push({ head: this.flat(from), body: this.list(arms, false) })
      }
      from = this.i
      const next = this.toks[this.i]?.raw
      if (next !== "elif" && next !== "else") break
    }
    return this.finish(a, parts, from)
  }

  /** Read the tail of a compound (the close word and its redirections). */
  private finish(a: number, parts: CompNode["parts"], from: number): CompNode {
    const t = this.toks[this.i]
    if (t) {
      this.i++
      const head = this.flat(from)
      const tail = this.simpleWords(false)
      parts.push({ head: [...head, ...tail], body: null })
    }
    const last = this.toks[Math.max(from, this.i - 1)]
    return { t: "comp", a, b: last ? Math.max(this.pos(last.end), a) : a, parts }
  }

  private simple(inParen: boolean): CmdNode {
    const start = this.toks[this.i]
    const words = this.simpleWords(inParen)
    const last = this.lastSolid()
    return { t: "cmd", a: this.pos(start?.start ?? 0), b: this.pos(last?.end ?? 0), words }
  }

  private lastSolid(): Tok | undefined {
    for (let k = this.i - 1; k >= 0; k--) {
      const t = this.toks[k]
      if (t && t.kind !== "space") return t
    }
    return undefined
  }

  private simpleWords(inParen: boolean): Word[] {
    const words: Word[] = []
    const toks: (Tok | null)[] = []
    for (;;) {
      const t = this.toks[this.i]
      if (
        !t ||
        t.kind === "op" ||
        t.kind === "newline" ||
        (t.kind === "close" && (inParen || this.parens > 0))
      )
        break
      if (t.kind === "space") {
        this.i++
        continue
      }
      const glue = this.glued()
      this.i++
      if (t.kind === "cont") {
        words.push(this.word({ ...t, text: "\\" }, glue), { t: "nl", text: "", glue: true })
        toks.push(null, null)
        continue
      }
      words.push(this.word(t, glue))
      toks.push(t.kind === "word" ? t : null)
      if (t.kind === "comment") break
    }
    if (this.depth < MAX_DEPTH) this.descend(words, toks)
    return words
  }

  /** Replace the payload word of a runner command by a parsed block. */
  private descend(words: Word[], toks: (Tok | null)[]): void {
    const idx: number[] = []
    for (let k = 0; k < toks.length; k++) if (toks[k]) idx.push(k)
    const texts = idx.map((k) => toks[k]?.raw ?? "")
    const quoted = idx.map((k) => {
      const p = toks[k]?.parts
      return p?.length === 1 && (p[0]?.kind === "sq" || p[0]?.kind === "dq")
    })
    const hit = findPayload(texts, quoted)
    const k = idx[hit]
    const t = k === undefined ? null : toks[k]
    const w = k === undefined ? undefined : words[k]
    if (!t || !w) return
    const u = unquote(t.raw)
    if (!u || u.inner.trim() === "") return
    const top = u.map.map((j) => this.pos(t.start + j))
    const body = new Parser(u.inner, top, this.ctx, this.depth + 1).parseAll()
    const oa = this.pos(t.start)
    const ce = this.pos(t.end)
    const ia = top[0] ?? oa
    const ib = top[top.length - 1] ?? ce
    w.t = "pay"
    w.open = this.ctx.top.slice(oa, ia)
    w.close = this.ctx.top.slice(ib, ce)
    w.body = body
  }
}

/**
 * Parse a shell command into a layout tree.
 *
 * @param command - The command text.
 * @returns The root list and the highlight ranges, sorted by start.
 */
export function parseShell(command: string): Parsed {
  const ctx: Ctx = { top: command, hl: [] }
  const root = new Parser(command, null, ctx, 0).parseAll()
  ctx.hl.sort((x, y) => x.start - y.start)
  return { root, hl: ctx.hl }
}
