/**
 * Terminal signals: the host side of `ctx.terminal`, the one way for a plugin
 * to send control sequences to the terminal.
 *
 * A plugin claims an OSC code and gives payloads. This module:
 * - checks each payload against a fixed table and adds the frame, so a plugin
 *   can send no CSI, no clipboard write and no second sequence;
 * - sends each frame with one write call of the raw stdout path. The
 *   compositor also writes each screen frame with one call, so a signal goes
 *   before or after a frame, never inside it;
 * - sends the reset of each code that was written, at exit and after a crash.
 *
 * A payload is a **state** (the last one stays true) or an **event** (true one
 * time). The host sends the last state again at `attach` and after SIGCONT. It
 * never sends an event again.
 *
 * iTerm2 reads a directory (OSC 7) as a new shell prompt, and the status
 * (OSC 7501) of a program that works or waits ends at a prompt. So the present
 * status goes out after a directory, in the same write. Two exceptions:
 * - `done` and `error` stay at a prompt, so they do not go out again after a
 *   directory or after SIGCONT;
 * - the release of a directory slot sends its reset, and then the status in a
 *   second write.
 *
 * The checks prevent errors of a plugin. They are not a security boundary,
 * because a plugin runs in the same process.
 *
 * @module ui/terminal/terminal-signals
 */

import type { ProbeReply, TerminalProbe } from "./probe-types.ts"

/** What a plugin gets as `ctx.terminal`. */
export interface TerminalSignals {
  /**
   * Null: no permission, unknown code, or claimed by another plugin.
   * `crash`: the payload to send after a crash, checked here, only for code 7501.
   */
  claim(code: number, opts?: { crash?: string }): TerminalSlot | null
  /** Ask for one probe. The listener can run more than one time. */
  onProbe(listener: (probe: TerminalProbe) => void): () => void
}

/** One claimed OSC code. */
export interface TerminalSlot {
  /** The payload after `ESC ] <code> ;`. False: rejected, released, or an event before `attach`. */
  write(payload: string): boolean
  /** Send the reset of this code and free it. Safe to call again. */
  release(): void
}

/** What the host must know about the terminal before it sends a byte. */
export interface TerminalFacts {
  env: NodeJS.ProcessEnv
  /** True only if stdin and stdout are terminals. */
  isTTY: boolean
}

/** The host side. No plugin sees it. */
export interface TerminalSignalHost {
  forPlugin(id: string, permissions: readonly string[], warn: (m: string) => void): TerminalSignals
  /** Release each slot and remove each probe listener of one plugin, for example after a failed setup. */
  releasePlugin(id: string): void
  /** True if a plugin asked for a probe and the terminal rules permit output. */
  wantsProbe(facts: TerminalFacts): boolean
  /**
   * Call it when the editor started. It also sends the probe, if `wantsProbe`
   * is true. The caller must have a SIGHUP handler that ends the process: the
   * host adds its own listener, and that removes the default end.
   */
  attach(facts: TerminalFacts & { write: (s: string) => unknown }): void
  onReply(reply: ProbeReply): void
  detach(opts?: { crash?: boolean }): void
}

/** The process events that the host uses. Tests give a fake. */
export interface ProcessEvents {
  on(event: string, listener: () => void): unknown
  prependListener(event: string, listener: () => void): unknown
  off(event: string, listener: () => void): unknown
}

/** Injected parts. The defaults are the real process and clock. */
export interface TerminalSignalDeps {
  events: ProcessEvents
  /** Run `fn` after `ms`. The result cancels it. */
  schedule: (fn: () => void, ms: number) => () => void
}

const OSC = "\x1b]"
const ST = "\x1b\\"
/** Status query, XTVERSION, then DA1. Terminals answer in order, so DA1 is the fence. */
const PROBE = `${OSC}7501;?${ST}\x1b[>0q\x1b[c`
const PROBE_TIMEOUT_MS = 2_000
const MAX_FRAME_BYTES = 4_096

// C0, DEL and C1.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
/** Characters that change the direction of text, so that it reads as something else. */
const DIRECTION = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/

const HOST = "[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?"
const DIRECTORY = new RegExp(`^file://(?:${HOST})?(/(?:[A-Za-z0-9._~/-]|%[0-9A-F]{2})*)$`)
const PROGRESS = /^4;[0-4];(?:100|[1-9]?[0-9])$/
const TEXT_NOTIFICATION = /^\p{L}/u
const KITTY_NOTIFICATION =
  /^i=[A-Za-z0-9_+.-]{1,32}:d=[01]:e=1:o=unfocused:p=(?:title|body);([A-Za-z0-9+/=]+)$/
const TITLED_NOTIFICATION = /^notify;[^;]+;[^;]+$/
const STATUS =
  /^state=(?:idle|working|blocked|done|error|clear)(?::[a-z]{1,16}=[A-Za-z0-9_.,+/=-]*)*$/

/** Decoded size limits of the base64 fields of code 7501. */
const STATUS_TEXT_LIMITS: ReadonlyMap<string, number> = new Map([
  ["msg", 2_048],
  ["title", 192],
])

/**
 * The states that stay after a shell prompt. The host does not send them
 * again: after a key press, a terminal can read the same record as a new
 * result and notify the user a second time.
 */
const STAYS_AFTER_PROMPT = /^state=(?:done|error)(?::|$)/

type PayloadType = "state" | "event"

interface CodeRule {
  /** The type of a payload, or null if it does not have the permitted form. */
  classify(payload: string): PayloadType | null
  /** Direction characters are rejected in the raw payload. */
  rawText?: boolean
  /** Bytes before the first state of a slot. */
  open?: string
  /** The reset bytes. `first` is the first state that the slot accepted. */
  reset?(first: string): string
}

function frame(code: number, payload: string): string {
  return `${OSC}${code};${payload}${ST}`
}

/** True for text with no control character, no direction character and no lone surrogate. */
function isPlainText(text: string): boolean {
  return text.isWellFormed() && !CONTROL.test(text) && !DIRECTION.test(text)
}

/** True for canonical base64 of plain UTF-8 text with `maxBytes` bytes or less. */
function isPlainBase64(value: string, maxBytes: number): boolean {
  const bytes = Buffer.from(value, "base64")
  // The decoder is lenient. Only canonical base64 gives the same text again.
  if (bytes.toString("base64") !== value || bytes.length > maxBytes) return false
  try {
    return isPlainText(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch {
    return false
  }
}

function isPlainPath(path: string): boolean {
  try {
    return isPlainText(decodeURIComponent(path))
  } catch {
    return false
  }
}

function isStatusRecord(payload: string): boolean {
  if (!STATUS.test(payload)) return false
  const seen = new Set<string>()
  for (const field of payload.split(":")) {
    const equals = field.indexOf("=")
    const key = field.slice(0, equals)
    if (seen.has(key)) return false
    seen.add(key)
    const limit = STATUS_TEXT_LIMITS.get(key)
    if (limit !== undefined && !isPlainBase64(field.slice(equals + 1), limit)) return false
  }
  return true
}

/**
 * Title. `CSI 22` saves the title of the shell and `CSI 23` restores it, with
 * the number of the code. The empty title is for a terminal with no title stack.
 */
function titleRule(code: 0 | 2): CodeRule {
  return {
    classify: (p) => (p.length > 0 ? "state" : null),
    rawText: true,
    open: `\x1b[22;${code}t`,
    reset: () => `${frame(code, "")}\x1b[23;${code}t`,
  }
}

const RULES: ReadonlyMap<number, CodeRule> = new Map<number, CodeRule>([
  // 0: the tab and the window. 2: only the window, in a terminal that has both.
  [0, titleRule(0)],
  [2, titleRule(2)],
  // Directory.
  [
    7,
    {
      classify: (p) => {
        const path = DIRECTORY.exec(p)?.[1]
        return path !== undefined && isPlainPath(path) ? "state" : null
      },
      reset: (first) => frame(7, first),
    },
  ],
  // Progress bar, or a notification text. A text starts with a letter and
  // progress starts with `4;`, so a text can never be read as progress.
  [
    9,
    {
      classify: (p) => {
        if (PROGRESS.test(p)) return "state"
        return TEXT_NOTIFICATION.test(p) ? "event" : null
      },
      rawText: true,
      reset: () => frame(9, "4;0;0"),
    },
  ],
  // kitty notification. No `a`, `c` or `p=?` key, so the terminal never replies.
  [
    99,
    {
      classify: (p) => {
        const text = KITTY_NOTIFICATION.exec(p)?.[1]
        return text !== undefined && isPlainBase64(text, MAX_FRAME_BYTES) ? "event" : null
      },
    },
  ],
  // Notification with a title.
  [777, { classify: (p) => (TITLED_NOTIFICATION.test(p) ? "event" : null), rawText: true }],
  // Program status.
  [
    7501,
    {
      classify: (p) => (isStatusRecord(p) ? "state" : null),
      reset: () => frame(7501, "state=clear"),
    },
  ],
])

/** The order of the resets. */
const RESET_ORDER = [9, 7501, 7, 2, 0] as const

/** Codes 0 and 2 set the same title, so they have one owner. */
const SAME_TITLE: ReadonlyMap<number, number> = new Map([
  [0, 2],
  [2, 0],
])

/** The type of a correct payload, or the reason to reject it. The reason never has the payload. */
function checkPayload(
  code: number,
  rule: CodeRule,
  payload: unknown,
): { type: PayloadType } | { reason: string } {
  if (typeof payload !== "string") return { reason: "it is not a string" }
  // The length check comes first, so that no pattern runs on a very long text.
  if (
    payload.length > MAX_FRAME_BYTES ||
    Buffer.byteLength(frame(code, payload)) > MAX_FRAME_BYTES
  ) {
    return { reason: `the sequence is longer than ${MAX_FRAME_BYTES} bytes` }
  }
  if (!payload.isWellFormed() || CONTROL.test(payload)) {
    return { reason: "it has a control character or a lone surrogate" }
  }
  if (rule.rawText && DIRECTION.test(payload)) {
    return { reason: "it has a direction character" }
  }
  const type = rule.classify(payload)
  return type === null ? { reason: "its form is not permitted" } : { type }
}

/** False for a terminal that possibly prints an unknown OSC as text. */
function permitsOutput({ env, isTTY }: TerminalFacts): boolean {
  const term = env.TERM ?? ""
  if (!isTTY || term === "" || term === "dumb" || term === "linux") return false
  // GNU screen. tmux also uses a `screen` TERM, and it sets TMUX.
  return !env.STY && !(term.startsWith("screen") && !env.TMUX)
}

interface Slot {
  readonly code: number
  readonly rule: CodeRule
  readonly owner: string
  readonly crash: string | null
  /** The first and the last accepted state. */
  first: string | null
  last: string | null
  /** A state went to the terminal, so a reset is due. */
  written: boolean
}

interface ProbeListener {
  readonly owner: string
  readonly run: (probe: TerminalProbe) => void
  readonly warn: (m: string) => void
}

const REAL_DEPS: TerminalSignalDeps = {
  events: process as unknown as ProcessEvents,
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

/** Make a host. Production code uses {@link cliTerminalSignals}. */
export function createTerminalSignalHost(deps: TerminalSignalDeps = REAL_DEPS): TerminalSignalHost {
  const { events, schedule } = deps
  const slots = new Map<number, Slot>()
  const listeners = new Set<ProbeListener>()
  /** Plugins that already got the warning about a rejected payload. */
  const warned = new Set<string>()
  /** The raw write function while attached. */
  let output: ((s: string) => unknown) | null = null
  let detached = false
  let crashed = false
  /**
   * SIGHUP came, so the terminal is possibly closed. A write to a closed
   * terminal fails later, as a rejection that ends the process. The process
   * must live until the exit guards saved their data, so only `detach` writes.
   */
  let hungUp = false
  /** The probe of this attach, or null if none was sent. */
  let probe: TerminalProbe | null = null
  let cancelProbeTimer: (() => void) | null = null
  /** The caller asked `wantsProbe`, got false, and so made no reply filter. */
  let probeRefused = false

  const send = (bytes: string): boolean => {
    if (output === null) return false
    try {
      output(bytes)
      return true
    } catch {
      // Only an error of the call itself. The write to a closed terminal fails
      // later, and no `try` here can catch that (see `hungUp`).
      return false
    }
  }

  /** The frame of a state. Call it only to send the result: a reset is then due. */
  const stateBytes = (slot: Slot, payload: string): string => {
    const open = slot.written ? "" : (slot.rule.open ?? "")
    // Set it before the write: a write that throws possibly sent some bytes.
    slot.written = true
    return open + frame(slot.code, payload)
  }

  /** The present status, or nothing if the terminal still shows it after a prompt. */
  const statusBytes = (): string => {
    const slot = slots.get(7501)
    if (slot === undefined || slot.last === null) return ""
    return slot.written && STAYS_AFTER_PROMPT.test(slot.last) ? "" : stateBytes(slot, slot.last)
  }

  const sendState = (slot: Slot, payload: string): boolean =>
    send(stateBytes(slot, payload) + (slot.code === 7 ? statusBytes() : ""))

  const sendReset = (slot: Slot): void => {
    if (!slot.written || slot.first === null) return
    slot.written = false
    const bytes = slot.rule.reset?.(slot.first)
    if (bytes !== undefined) send(bytes)
  }

  const resendStates = (): void => {
    if (hungUp) return
    for (const slot of slots.values()) {
      if (slot.last !== null && slot.code !== 7501) sendState(slot, slot.last)
    }
    // A directory has the status in its write.
    if (typeof slots.get(7)?.last === "string") return
    const status = statusBytes()
    if (status !== "") send(status)
  }

  const tell = (listener: ProbeListener): void => {
    if (probe === null || !listeners.has(listener)) return
    try {
      listener.run({ ...probe })
    } catch {
      listener.warn("ctx.terminal: a probe listener threw an error")
    }
  }

  const updateProbe = (change: Partial<TerminalProbe>): void => {
    if (probe === null) return
    const before = probe
    const next = { ...before, ...change }
    if (
      next.settled === before.settled &&
      next.name === before.name &&
      next.status === before.status
    ) {
      return
    }
    probe = next
    for (const listener of [...listeners]) tell(listener)
  }

  const stopProbeTimer = (): void => {
    cancelProbeTimer?.()
    cancelProbeTimer = null
  }

  const startProbe = (): void => {
    probe = { settled: false, name: null, status: null }
    cancelProbeTimer = schedule(() => {
      cancelProbeTimer = null
      updateProbe({ settled: true })
    }, PROBE_TIMEOUT_MS)
    send(PROBE)
  }

  const wantsProbe = (facts: TerminalFacts): boolean => listeners.size > 0 && permitsOutput(facts)

  const onCrash = (): void => {
    crashed = true
  }
  const onHangup = (): void => {
    hungUp = true
  }
  const onExit = (): void => detach({ crash: crashed })

  const detach = (opts: { crash?: boolean } = {}): void => {
    detached = true
    if (output === null) return
    stopProbeTimer()
    probe = null
    events.off("exit", onExit)
    events.off("uncaughtExceptionMonitor", onCrash)
    events.off("SIGCONT", resendStates)
    events.off("SIGHUP", onHangup)
    const crashes = [...slots.values()].filter((slot) => slot.written && slot.crash !== null)
    for (const code of RESET_ORDER) {
      const slot = slots.get(code)
      if (slot !== undefined) sendReset(slot)
    }
    if (opts.crash === true) {
      for (const slot of crashes) send(frame(slot.code, slot.crash ?? ""))
    }
    output = null
  }

  const releaseSlot = (slot: Slot): void => {
    // After SIGHUP the slot stays, so that `detach` sends its reset.
    if (hungUp || slots.get(slot.code) !== slot) return
    const isDirectory = slot.code === 7 && slot.written
    sendReset(slot)
    slots.delete(slot.code)
    // The reset of a directory is also a directory.
    const status = isDirectory && output !== null ? statusBytes() : ""
    if (status !== "") send(status)
  }

  const makeSlot = (slot: Slot, warnRejected: (reason: string) => void): TerminalSlot => {
    const isOwner = (): boolean => slots.get(slot.code) === slot
    return {
      write(payload) {
        if (detached || !isOwner()) return false
        const check = checkPayload(slot.code, slot.rule, payload)
        if ("reason" in check) {
          warnRejected(check.reason)
          return false
        }
        if (check.type === "event") return !hungUp && send(frame(slot.code, payload))
        slot.first ??= payload
        slot.last = payload
        return output === null || hungUp || sendState(slot, payload)
      },
      release: () => releaseSlot(slot),
    }
  }

  return {
    forPlugin(id, permissions, warnPlugin) {
      const warn = (message: string): void => {
        try {
          warnPlugin(message)
        } catch {
          // A broken log must not make `write` throw.
        }
      }
      return {
        claim(code, opts) {
          const rule = RULES.get(code)
          if (rule === undefined || !permissions.includes(`ui:osc:${code}`)) return null
          const current = slots.get(code) ?? slots.get(SAME_TITLE.get(code) ?? code)
          if (current !== undefined) {
            warn(
              `ctx.terminal: OSC ${current.code} is already claimed by plugin "${current.owner}"`,
            )
            return null
          }
          let crash: string | null = null
          const wanted: unknown = opts?.crash
          if (wanted !== undefined) {
            const check =
              code === 7501
                ? checkPayload(code, rule, wanted)
                : { reason: "only OSC 7501 can have one" }
            if ("reason" in check) {
              warn(`ctx.terminal: the crash payload of OSC ${code} is ignored: ${check.reason}`)
            } else {
              crash = wanted as string
            }
          }
          const slot: Slot = {
            code,
            rule,
            owner: id,
            crash,
            first: null,
            last: null,
            written: false,
          }
          slots.set(code, slot)
          return makeSlot(slot, (reason) => {
            if (warned.has(id)) return
            warned.add(id)
            warn(`ctx.terminal: a payload for OSC ${code} was rejected: ${reason}`)
          })
        },
        onProbe(run) {
          const listener: ProbeListener = { owner: id, run, warn }
          listeners.add(listener)
          // A late listener gets the present result. Without a probe it gets
          // nothing: no reply filter is there, so no probe can go out now.
          if (probe !== null) queueMicrotask(() => tell(listener))
          return () => {
            listeners.delete(listener)
          }
        },
      }
    },

    releasePlugin(id) {
      for (const slot of [...slots.values()]) if (slot.owner === id) releaseSlot(slot)
      for (const listener of [...listeners]) if (listener.owner === id) listeners.delete(listener)
    },

    wantsProbe(facts) {
      const wanted = wantsProbe(facts)
      probeRefused = !wanted
      return wanted
    },

    attach(facts) {
      if (output !== null || !permitsOutput(facts)) return
      // The listeners come before the first byte, so each byte has a cleanup.
      // `exit` goes first in the list: the terminal is then clean before the
      // exit work of a plugin, which can be slow.
      events.prependListener("exit", onExit)
      events.on("uncaughtExceptionMonitor", onCrash)
      events.on("SIGCONT", resendStates)
      // First in the list: no later SIGHUP listener can cause a write.
      events.prependListener("SIGHUP", onHangup)
      output = facts.write
      detached = false
      crashed = false
      hungUp = false
      resendStates()
      if (!probeRefused && wantsProbe(facts)) startProbe()
    },

    onReply(reply) {
      if (reply.kind === "status") updateProbe({ status: reply.payload })
      else if (reply.kind === "name") updateProbe({ name: reply.text })
      else {
        stopProbeTimer()
        updateProbe({ settled: true })
      }
    },

    detach,
  }
}

let singleton: TerminalSignalHost | null = null

/** The process singleton. */
export function cliTerminalSignals(): TerminalSignalHost {
  singleton ??= createTerminalSignalHost()
  return singleton
}
