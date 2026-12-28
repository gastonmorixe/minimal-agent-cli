/**
 * tmux smoke: end-to-end regression guard for **Bug A + Bug B** (May 2026 -
 * see project memory `#abort-quit-fsm` and `src/bus/abort-quit-keystroke.test.ts`).
 *
 * Spawns `src/editor-controller.abort-keystroke-tmux-driver.ts` (which wires a REAL
 * `EditorController` into `runReplLiveArea`) inside a tmux pane, drives byte
 * sequences via `tmux paste-buffer` (which preserves the literal bytes - the
 * conventional `tmux send-keys` translates key names through tmux's input
 * keymap and would NOT deliver `\x1b[99;5u` verbatim), and asserts:
 *
 *   1. **Kitty CSI-u Ctrl+C while working** produces the `✘ ABORTED` echo +
 *      restored buffer + armed footer ("✘ Aborted.  ⌃C to quit · 10s · esc resume").
 *      Pre-fix this byte sequence bypassed the FSM via the legacy
 *      `consumeEscape() === "cancel"` path and silently exited the REPL.
 *
 *   2. **Kitty CSI-u ESC while working** produces the `✘ ABORTED` echo +
 *      restored buffer, and the agent stays alive (NO goodbye banner).
 *      Pre-fix this byte sequence fell through `parseModifiedKeySequence`
 *      to `"ignore"` and silently no-op'd.
 *
 * Why this lives alongside the unit-level tests (`abort-quit-keystroke.test.ts`):
 *   - Unit tests pin the state-machine + byte-decoding wiring.
 *   - tmux smoke validates the same path lands the right characters in the
 *     pane (compositor + interceptor + status bus all engaged). Bugs in
 *     transcript rendering would not surface at the unit level.
 *
 * The xterm modifyOtherKeys variant is covered by the unit tests; the kitty
 * variant suffices for tmux smoke because both go through the same
 * `parseModifiedKeySequence` branches.
 */

import { describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { waitForScreen } from "../test-utils/wait-for.ts"

function haveTmux(): boolean {
  return spawnSync("tmux", ["-V"]).status === 0
}

const desc = haveTmux() ? describe : describe.skip

function killSession(name: string): void {
  spawnSync("tmux", ["kill-session", "-t", name], { stdio: "ignore" })
}

/**
 * Atomically replace tmux's paste buffer with the given bytes, then paste
 * them into `session`. Used to deliver literal byte sequences (CSI-u kitty
 * keys, modifyOtherKeys, etc.) without going through tmux's key keymap.
 */
function pasteBytes(session: string, bytes: string): void {
  // `tmux load-buffer -` reads from stdin. We pipe the raw bytes in.
  const load = spawnSync("tmux", ["load-buffer", "-"], { input: bytes })
  expect(load.status).toBe(0)
  // tmux >= 3.7 passes pasted bytes through vis(3), so ESC arrives as the
  // text "^[". `-S` turns that off. Older tmux rejects `-S`, so fall back.
  let paste = spawnSync("tmux", ["paste-buffer", "-S", "-t", session])
  if (paste.status !== 0) paste = spawnSync("tmux", ["paste-buffer", "-t", session])
  expect(paste.status).toBe(0)
}

/** The last pane text of each session, for the error when the pane is gone. */
const lastScreens = new Map<string, string>()

/**
 * One capture of the pane text. Throws when the pane is gone (the driver
 * ended, for example after a crash), with the last screen that it had.
 */
function capturePane(session: string): string {
  const cap = spawnSync("tmux", ["capture-pane", "-t", session, "-p"])
  if (cap.status !== 0) {
    const why = cap.stderr?.toString().trim() ?? ""
    const last = lastScreens.get(session) ?? "(none)"
    throw new Error(`tmux capture-pane failed for ${session}: ${why}\nlast screen:\n${last}`)
  }
  const screen = cap.stdout?.toString() ?? ""
  lastScreens.set(session, screen)
  return screen
}

// Each key waits for a NAMED VISIBLE STATE. A fixed sleep was a guess about
// the speed of the machine: on a loaded machine the key arrived before the
// program was ready, and the failure looked like a product fault.
//
// The poll must not hide a lost key. So each key is sent ONE time, after its
// state is on the screen, and no poll loop sends a key.

/** Limit for state 1. It includes the cold start of `bun run` in the pane. */
const READY_LIMIT_MS = 10000
/** Limit for each state after a key: one turn start or one repaint. */
const STATE_LIMIT_MS = 5000

/**
 * STATE 1, "REPL ready": the editor prompt row `❯` is at the start of a line.
 * `EditorController.start()` paints that row AFTER it sets raw mode and adds
 * its stdin listener (`editor-controller.ts`, `start()`), so the editor accepts
 * keys when the row is visible. tmux removes the trailing space of `❯ `.
 */
function waitForReplReady(session: string): void {
  waitForScreen(() => capturePane(session), /^❯/m, {
    timeoutMs: READY_LIMIT_MS,
    what: "REPL ready (editor prompt row `❯`)",
  })
}

/**
 * STATE 2, "reply active": the stream text `working on: <prompt>` is on the
 * screen. The fake agent of the driver yields that line as the first chunk of
 * the turn and then holds the turn open until the abort signal. So the turn
 * start hooks are done, the turn streams, and the FSM is `working`. The abort
 * key is sent only after this state.
 */
function waitForReplyActive(session: string, prompt: string): void {
  waitForScreen(() => capturePane(session), `working on: ${prompt}`, {
    timeoutMs: STATE_LIMIT_MS,
    what: "reply active (stream text `working on: <prompt>`)",
  })
}

/** RESULT state: `text` is on the screen after the abort key. No key is sent here. */
function waitForResult(session: string, text: string | RegExp, what: string): void {
  waitForScreen(() => capturePane(session), text, { timeoutMs: STATE_LIMIT_MS, what })
}

/**
 * Fixed sleep, kept on purpose. The asserts after it include ABSENT text (no
 * armed footer, no goodbye banner). No visible state says "nothing more will
 * come", so a poll cannot replace this wait. It starts after the last positive
 * result state. The old test made its one capture 800 ms after the key, so
 * with 800 ms after the abort echo the absent-text asserts are never earlier
 * than before.
 */
const SETTLE_MS = 800

function captureSettled(session: string): string {
  Bun.sleepSync(SETTLE_MS)
  return capturePane(session)
}

// Above the sum of the poll limits of the longest test (kitty ESC): 10000
// ready + 5000 active + 5000 echo + 800 settle + 5000 restored buffer + 5000
// second reply = 30800. The old limit was 15000, below that sum. A normal run
// needs about 2 s for each test.
const TMUX_TIMEOUT = 35000

desc("tmux smoke: abort-keystroke - kitty/xterm encodings route through FSM", () => {
  it(
    "kitty CSI-u Ctrl+C (\\x1b[99;5u) while working → abort echo + armed footer (Bug A)",
    () => {
      const session = `abort-ctrl-c-${Date.now()}`
      killSession(session)
      const start = spawnSync("tmux", [
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "120",
        "-y",
        "30",
        "bun run src/editor-controller.abort-keystroke-tmux-driver.ts; sleep 2",
      ])
      expect(start.status).toBe(0)

      try {
        // State 1 (REPL ready), then type the prompt.
        waitForReplReady(session)
        spawnSync("tmux", ["send-keys", "-t", session, "first prompt", "Enter"])
        // State 2 (reply active), then the abort key, ONE time.
        waitForReplyActive(session, "first prompt")
        pasteBytes(session, "\x1b[99;5u")
        // Result: the abort echo, then the armed footer. Both are asserted below.
        waitForResult(session, "✘ ABORTED", "abort echo after kitty Ctrl+C")
        waitForResult(session, "⌃C to quit", "armed footer after kitty Ctrl+C")
        const pane = captureSettled(session)

        // Pre-fix this assertion FAILED - the path bypassed the FSM and the
        // REPL quit silently with no echo.
        expect(pane).toContain("✘ ABORTED")
        // Buffer was restored (not cleared, which was the legacy bug).
        expect(pane).toContain("first prompt")
        // Armed footer reflects post-abort source. `⌃C to quit` is the
        // post-abort verb (idle-confirm would say `⌃C confirm` instead),
        // so this substring is source-discriminating as well as
        // presence-asserting.
        expect(pane).toContain("⌃C to quit")
        // Did NOT print the goodbye banner: a single Ctrl+C never quits.
        expect(pane).not.toContain("thanks for using minimal-agent")
      } finally {
        killSession(session)
      }
    },
    TMUX_TIMEOUT,
  )

  it(
    "kitty CSI-u ESC (\\x1b[27u) while working → abort echo, NO banner, agent alive (Bug B)",
    () => {
      const session = `abort-esc-${Date.now()}`
      killSession(session)
      const start = spawnSync("tmux", [
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "120",
        "-y",
        "30",
        "bun run src/editor-controller.abort-keystroke-tmux-driver.ts; sleep 2",
      ])
      expect(start.status).toBe(0)

      try {
        // State 1 (REPL ready), then type the prompt.
        waitForReplReady(session)
        spawnSync("tmux", ["send-keys", "-t", session, "first prompt", "Enter"])
        // State 2 (reply active), then the abort key, ONE time.
        waitForReplyActive(session, "first prompt")
        pasteBytes(session, "\x1b[27u")
        // Result: the abort echo.
        waitForResult(session, "✘ ABORTED", "abort echo after kitty ESC")
        const pane1 = captureSettled(session)

        // ESC abort echo present, buffer restored.
        expect(pane1).toContain("✘ ABORTED")
        expect(pane1).toContain("first prompt")
        // ESC never arms (rule 4): no armed footer. We check for `⌃C` itself
        // (the only place it appears is the armed footer) rather than a verb
        // substring, so an accidental layout shift can't sneak past.
        expect(pane1).not.toContain("⌃C")
        // ESC never quits: no banner.
        expect(pane1).not.toContain("thanks for using minimal-agent")

        // Agent is still alive - submit a second prompt and verify it gets
        // processed.
        // The keys below need the state "buffer restored": the editor row
        // is `❯ first prompt` alone on a line. (The scrollback row starts
        // with a time, and the echo row with `✘ ABORTED`.)
        waitForResult(session, /^❯ first prompt$/m, "restored buffer in the editor row")
        spawnSync("tmux", ["send-keys", "-t", session, " - second", "Enter"])
        // Result: the second turn streams. The assert below checks the same text.
        waitForResult(session, "working on: first prompt - second", "second reply active")
        const pane2 = capturePane(session)
        expect(pane2).toContain("working on: first prompt - second")
      } finally {
        killSession(session)
      }
    },
    TMUX_TIMEOUT,
  )

  it(
    "bare ESC (\\x1b) while working: same UX as kitty ESC (parity)",
    () => {
      const session = `abort-esc-bare-${Date.now()}`
      killSession(session)
      const start = spawnSync("tmux", [
        "new-session",
        "-d",
        "-s",
        session,
        "-x",
        "120",
        "-y",
        "30",
        "bun run src/editor-controller.abort-keystroke-tmux-driver.ts; sleep 2",
      ])
      expect(start.status).toBe(0)

      try {
        // State 1 (REPL ready), then type the prompt.
        waitForReplReady(session)
        spawnSync("tmux", ["send-keys", "-t", session, "bare esc test", "Enter"])
        // State 2 (reply active), then the abort key, ONE time.
        waitForReplyActive(session, "bare esc test")
        // tmux send-keys `Escape` literally sends the bare \x1b byte.
        spawnSync("tmux", ["send-keys", "-t", session, "Escape"])
        // Result: the abort echo.
        waitForResult(session, "✘ ABORTED", "abort echo after bare ESC")
        const pane = captureSettled(session)

        expect(pane).toContain("✘ ABORTED")
        expect(pane).toContain("bare esc test")
        // No armed footer: same rationale as the kitty-ESC parity above.
        expect(pane).not.toContain("⌃C")
        expect(pane).not.toContain("thanks for using minimal-agent")
      } finally {
        killSession(session)
      }
    },
    TMUX_TIMEOUT,
  )
})
