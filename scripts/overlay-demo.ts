#!/usr/bin/env bun
/**
 * Interactive demo of the live-area overlay pieces.
 *
 * Uses the real `ChoiceModal`, `QuitModal`, `InputCaptureStack` and
 * `translateEditorKey`. The live area itself is a small stand-in painter,
 * not the real compositor, so the demo has no core runtime and no model.
 *
 * Run: `bun run scripts/overlay-demo.ts`
 *
 * Commands at the prompt:
 *   /choice        open a ChoiceModal (blocking, above the prompt)
 *   /quit          open the QuitModal
 *   /stack         open a ChoiceModal, then a QuitModal on top (LIFO)
 *   /toast <text>  show a non-blocking alert in the footer for 3 s
 *   /exit          leave (Ctrl+C also works at any time)
 */

import { translateEditorKey } from "../src/ask-user-host.ts"
import { InputCaptureStack } from "../src/input/input-capture-stack.ts"
import { ChoiceModal } from "../src/ui/choice-modal.ts"
import type { LiveOverlay } from "../src/ui/overlay.ts"
import { QuitModal } from "../src/ui/quit-modal.ts"

const ESC = "\x1b"
const DIM = `${ESC}[2m`
const RESET = `${ESC}[0m`
const YELLOW = `${ESC}[33m`
const INVERSE = `${ESC}[7m`

const out = process.stdout
const stack = new InputCaptureStack()

/** Open modals, in push order. The last one paints on top. */
const modals: { id: string; overlay: LiveOverlay }[] = []
/** Active non-blocking alerts. */
const toasts: { text: string; until: number }[] = []

let input = ""
let paintedRows = 0
let seq = 0

function width(): number {
  return Math.max(20, out.columns ?? 80)
}

/** Build the live-area rows: activity row, modal, prompt, footer layer. */
function liveRows(): string[] {
  const rows: string[] = []
  const top = modals.at(-1)
  rows.push(
    top
      ? `${DIM}○ paused: modal "${top.id}" owns the keys (stack depth ${stack.depth()})${RESET}`
      : `${DIM}● idle${RESET}`,
  )
  if (top) rows.push(...top.overlay.render(width()))
  rows.push(`› ${input}${top ? "" : `${INVERSE} ${RESET}`}`)

  // Footer layer: a toast obscures the base footer, like FOOTER_LAYER_OVERLAY.
  const now = Date.now()
  const live = toasts.filter((t) => t.until > now)
  if (live.length > 0) {
    for (const t of live) rows.push(`${YELLOW}▲ ${t.text}${RESET}`)
  } else {
    rows.push(`${DIM}/choice  /quit  /stack  /toast <text>  /exit${RESET}`)
  }
  return rows
}

function clearLive(): void {
  if (paintedRows > 1) out.write(`${ESC}[${paintedRows - 1}F`)
  out.write(`\r${ESC}[J`)
  paintedRows = 0
}

function paint(): void {
  clearLive()
  const rows = liveRows()
  out.write(rows.join("\r\n"))
  paintedRows = rows.length
}

/** Write a line into scrollback above the live area. */
function log(line: string): void {
  clearLive()
  out.write(`${line}\r\n`)
  paint()
}

/** Push a blocking modal. It halts every key until it closes. */
function openModal(id: string, overlay: LiveOverlay): Promise<unknown> {
  return new Promise((resolve) => {
    const uid = `${id}#${++seq}`
    const entry = { id, overlay }
    modals.push(entry)
    const dispose = stack.push(uid, (key) => {
      const k = translateEditorKey(key)
      if (!k) return true
      const res = overlay.onKey(k)
      if (res !== "stay") {
        dispose()
        modals.splice(modals.indexOf(entry), 1)
        resolve(res.result)
      }
      paint()
      return true
    })
    paint()
  })
}

function choiceModal(): ChoiceModal {
  return new ChoiceModal({
    title: "Apply this change?",
    body: "The agent wants to write 3 files.\nPick an option. Esc cancels.",
    options: [
      { id: "allow", label: "Allow", description: "Write the files once." },
      { id: "always", label: "Always", description: "Allow for this session." },
      { id: "deny", label: "Deny", description: "Refuse the write.", destructive: true },
    ],
  })
}

function toast(text: string): void {
  const ms = 3000
  toasts.push({ text, until: Date.now() + ms })
  paint()
  setTimeout(() => {
    const now = Date.now()
    for (let i = toasts.length - 1; i >= 0; i--) {
      const t = toasts[i]
      if (t && t.until <= now) toasts.splice(i, 1)
    }
    paint()
  }, ms + 20)
}

function runCommand(line: string): void {
  const [cmd, ...rest] = line.trim().split(/\s+/)
  switch (cmd) {
    case "/choice":
      void openModal("choice", choiceModal()).then((r) => log(`choice result: ${JSON.stringify(r)}`))
      return
    case "/quit":
      void openModal("quit", new QuitModal()).then((r) => log(`quit result: ${JSON.stringify(r)}`))
      return
    case "/stack":
      void openModal("choice", choiceModal()).then((r) =>
        log(`(bottom) choice result: ${JSON.stringify(r)}`),
      )
      void openModal("quit", new QuitModal()).then((r) =>
        log(`(top) quit result: ${JSON.stringify(r)}`),
      )
      return
    case "/toast":
      toast(rest.join(" ") || "Something happened")
      return
    case "/exit":
      exit()
      return
    case undefined:
    case "":
      return
    default:
      log(`you typed: ${line}`)
  }
}

/** Decode one raw stdin chunk into canonical key names. */
function decode(buf: string): string[] {
  const keys: string[] = []
  let i = 0
  while (i < buf.length) {
    const rest = buf.slice(i)
    const arrow = /^\x1b\[([ABCD])/.exec(rest)
    if (arrow?.[1]) {
      const map: Record<string, string> = {
        A: "ArrowUp",
        B: "ArrowDown",
        C: "ArrowRight",
        D: "ArrowLeft",
      }
      keys.push(map[arrow[1]] ?? "")
      i += 3
      continue
    }
    const ch = buf[i] ?? ""
    const code = ch.charCodeAt(0)
    if (ch === ESC) keys.push("Escape")
    else if (ch === "\r" || ch === "\n") keys.push("Enter")
    else if (ch === "\t") keys.push("Tab")
    else if (code === 0x7f || code === 0x08) keys.push("Backspace")
    else if (code < 0x20) keys.push(`Ctrl+${String.fromCharCode(code + 0x60)}`)
    else keys.push(ch)
    i += 1
  }
  return keys
}

function onKey(key: string): void {
  if (key === "Ctrl+c") return exit()
  if (stack.dispatch(key)) return
  if (key === "Enter") {
    const line = input
    input = ""
    if (line.trim()) log(`${DIM}› ${line}${RESET}`)
    runCommand(line)
    paint()
  } else if (key === "Backspace") {
    input = input.slice(0, -1)
    paint()
  } else if (key.length === 1) {
    input += key
    paint()
  }
}

function exit(): void {
  clearLive()
  out.write(`${ESC}[?25h`)
  if (process.stdin.isTTY) process.stdin.setRawMode(false)
  process.exit(0)
}

if (!process.stdin.isTTY) {
  console.error("overlay-demo needs a TTY.")
  process.exit(1)
}

process.stdin.setRawMode(true)
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk: string) => {
  for (const k of decode(chunk)) onKey(k)
})
out.on("resize", paint)
out.write(`${ESC}[?25l`)
log(`${DIM}overlay demo: type a command and press Enter. Ctrl+C exits.${RESET}`)
