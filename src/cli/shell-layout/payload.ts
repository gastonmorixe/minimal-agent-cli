/**
 * Payload descent helpers: find the quoted script word of a runner command
 * (`bash -c`, `ssh host`, `eval`, `docker exec ... sh -c`), and remove one
 * level of quotes from it.
 *
 * @module cli/shell-layout/payload
 */

import { scanSingle } from "./lex"

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"])
const PASS = new Set(["nohup", "time", "exec", "command", "builtin", "nice", "ionice", "stdbuf"])
const EXEC_HOSTS = new Set(["docker", "podman", "kubectl", "pct", "nerdctl", "orb", "lxc"])
const SSH_ARG = "bcDEeFIiJLlmOoPpQRSWw"
const SUDO_ARG = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-U", "-r", "-t"])
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/
const MAX_STEPS = 32

const base = (w: string | undefined): string => (w ?? "").replace(/^.*\//, "")
const isOpt = (w: string | undefined): boolean =>
  w !== undefined && w.startsWith("-") && w.length > 1

/**
 * Find the index of the quoted script word in the words of a simple command.
 *
 * @param words - The words of the command, as written (quotes kept).
 * @param quoted - For each word, true when the whole word is one quoted part.
 * @returns The index of the payload word, or -1.
 *
 * @example
 * ```ts
 * findPayload(["ssh", "host1", "'ls'"], [false, false, true]) // 2
 * ```
 */
export function findPayload(words: string[], quoted: boolean[]): number {
  const n = words.length
  let i = 0
  for (let step = 0; step < MAX_STEPS && i < n; step++) {
    while (i < n && ASSIGN.test(words[i] ?? "")) i++
    const name = base(words[i])
    if (name === "timeout") {
      i++
      while (isOpt(words[i])) i += words[i] === "-s" || words[i] === "-k" ? 2 : 1
      i++
    } else if (PASS.has(name)) {
      i++
      while (isOpt(words[i]))
        i += words[i] === "-n" || words[i] === "-c" || words[i] === "-o" ? 2 : 1
    } else if (name === "sudo") {
      i++
      while (isOpt(words[i])) i += SUDO_ARG.has(words[i] ?? "") ? 2 : 1
    } else if (name === "env") {
      i++
      while (isOpt(words[i]) || ASSIGN.test(words[i] ?? ""))
        i += words[i] === "-u" || words[i] === "-C" ? 2 : 1
    } else if (SHELLS.has(name)) {
      i++
      while (isOpt(words[i])) {
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(words[i] ?? "")) return quoted[i + 1] ? i + 1 : -1
        i += words[i] === "-o" || words[i] === "-O" ? 2 : 1
      }
      return -1
    } else if (name === "eval") {
      return quoted[i + 1] ? i + 1 : -1
    } else if (name === "watch") {
      i++
      while (isOpt(words[i])) i += words[i] === "-n" ? 2 : 1
      if (quoted[i]) return i
    } else if (name === "ssh") {
      i++
      while (isOpt(words[i])) {
        const w = words[i] ?? ""
        i += w.length === 2 && SSH_ARG.includes(w[1] ?? "") ? 2 : 1
      }
      i++
      if (quoted[i]) return i
    } else if (EXEC_HOSTS.has(name)) {
      let j = i + 1
      while (j < n && j < i + 4 && words[j] !== "exec") j++
      if (words[j] !== "exec") return -1
      j++
      while (j < n && words[j] !== "--" && !SHELLS.has(base(words[j]))) j++
      if (j >= n) return -1
      i = words[j] === "--" ? j + 1 : j
    } else return -1
  }
  return -1
}

/** One level of quotes removed from a word. */
export type Unquoted = {
  /** The text inside the quotes, with escapes removed. */
  inner: string
  /** For each index of `inner` (and one past the end), the index in the word. */
  map: number[]
  /** Length of the open quote text in the word. */
  openLen: number
  /** Length of the close quote text in the word. */
  closeLen: number
}

const DQ_ESCAPES = '$`"\\'

/**
 * Remove one level of quotes from a fully quoted word, and a second level for `"'...'"`.
 *
 * @param word - The word, with its quotes.
 * @returns The inner text and its index map, or null when the word is not one closed quote.
 */
export function unquote(word: string): Unquoted | null {
  const q = word[0]
  if (word.length < 2 || (q !== "'" && q !== '"') || word[word.length - 1] !== q) return null
  const inner: string[] = []
  const map: number[] = []
  const end = word.length - 1
  if (q === "'") {
    for (let j = 1; j < end; j++) {
      inner.push(word[j] ?? "")
      map.push(j)
    }
  } else {
    let j = 1
    while (j < end) {
      const c = word[j] ?? ""
      const next = word[j + 1] ?? ""
      if (c === "\\" && j + 1 < end && DQ_ESCAPES.includes(next)) {
        inner.push(next)
        map.push(j)
        j += 2
      } else {
        inner.push(c)
        map.push(j)
        j++
      }
    }
  }
  map.push(end)
  const text = inner.join("")
  if (q === '"' && text.length >= 2 && text[0] === "'" && scanSingle(text, 0) === text.length) {
    return { inner: text.slice(1, -1), map: map.slice(1, -1), openLen: 2, closeLen: 2 }
  }
  return { inner: text, map, openLen: 1, closeLen: 1 }
}
