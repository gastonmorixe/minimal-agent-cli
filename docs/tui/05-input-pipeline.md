---
title: Input pipeline
created_at: "2026-05-27T10:14:30.725679000-0400"
updated_at: "2026-05-27T10:14:30.725679000-0400"
tags: [tui, input, capture-stack, hooks, escape-parsing, fsm]
taillog:
 - "2026-05-27T10:14:30.725679000-0400 | Initial: input dispatch chain, capture stack, bracketed paste, abort FSM"
---

# Input pipeline

How one byte from stdin becomes a buffer mutation (or an abort, or a paste, or a mode toggle).

## The chain

```
┌───────────────────────────────────────────┐
│               ESC / key byte              │
└─────────────────────┬─────────────────────┘
                      ▼
              bracketed paste?
              ┌──────┴──────┐
             yes            no
              │              │
              ▼              ▼
       paste buffer       bare ESC?
       -> insert     ┌────────┴────────┐
                    yes               no
                  (wait              (parse
                bareEscapeMs)          CSI)
                     │                 │
                     └────────┬────────┘
                              ▼
                  InputCaptureStack.dispatch
                  ┌───────┬───────────┐
                claimed   not claimed
                  │           │
                  ▼           ▼
              transient   editor.key hook chain
              overlay     ┌─────┬──────────┐
              handler   claimed   not halted
                          │            │
                          ▼            ▼
                       plugin      abort-quit FSM
                       handler  ┌──────┬──────┐
                              esc/^C  default text
                                │           │
                                ▼           ▼
                          abortBus      EditorBuffer
                          .requestAbort  mutation
                                              │
                                              ▼
                                  scheduleRepaint -> setLiveArea
```

## Stage 1: bracketed paste

`EditorController.start` enables bracketed paste (`ESC[?2004h`). When the terminal wraps a paste in `ESC[200~ ... ESC[201~`, the dispatcher does not run the paste bytes as keys. No per-byte key dispatch, no abort heuristics - large pastes are common.

Whole-paste assembly (`src/editor/paste-assembler.ts`): after `ESC[200~`, each stdin chunk goes to the assembler. It keeps a partial end-marker tail across chunks, so a split `ESC[201~` is found. The buffer does not change until the end marker. While the paste is in progress, the footer shows a `pasting N kB` row (a byte count only, the text is not scanned). That paint goes through the trailing paste-paint coalesce, so a burst of chunks gives few paints. A nested `ESC[200~` inside the paste is removed, so hooks never see a raw marker. If no byte comes for 3 s and the end marker did not come, the paste goes in as literal text (no chain run), the status row clears, and one `paste.unterminated` warning goes out, so later typing is not hidden. Over 32 MB, the assembler stops the collect step, sends one `paste.too_large` warning, and the text goes in as literal text (never dropped).

At the end marker, the paste hook chain (`src/paste/paste-hooks.ts`, `PasteHookRegistry`) runs ONE time, with the whole text (`source: "bracketed"`). Hooks run by priority, higher first; the first non-null outcome wins, and a hook that throws is skipped with a `paste.hook_failed` warning:

- `{kind: "insert", text}`: the text goes in place of the paste.
- `{kind: "defer", run}`: only for a blank paste (Ghostty sends no text for an image). `AsyncPasteRunner` (`src/editor/async-paste-runner.ts`) runs one step at a time and drops a late result after `stop()` (epoch guard).
- `null` from every hook: the paste goes in as literal text.

The media hook (`src/paste/media-paste.ts`, priority 90) turns a dropped media path into an `[Image #id …]` token, and defers a blank paste to `clipboardImageToken` (the async native reader). Plugin hooks get priorities 0..80. All inserted text goes through the same sanitizer: printables and TAB, with CR, LF, CRLF and LFCR as one newline each. The tail rule (plan D11.1): the rest of the same read, after `ESC[201~`, is inert literal text, never keys, so a clipboard that holds a fake end marker and a CR cannot submit. Whole escape sequences there (CSI, SS3, OSC/DCS strings, ESC + one char) are dropped, C0 controls other than LF and TAB are dropped, and a CR or CRLF becomes one newline. When the rest holds another `ESC[200~`, the text before it is the tail, and a NEW paste starts after it; one read can hold N pastes, and the chain runs one time for each. A start marker split across reads is held and joined to the next read. The next read is keys again.

Ctrl+V (`\x16`) uses the same chain with `source: "clipboard"`, in this order: (1) the chain on `""`, where a sync insert (the Linux clipboard image) ends the flow; (2) the clipboard text, when not empty, through the chain (an insert wins, else the literal text); (3) when the text is empty or null, the media hook defer (the async clipboard image).

The CLI makes the process chain (`src/paste/paste-chain.ts`, `cliPasteChain()`) before the plugin UI loads, with a lazy session id getter that `main.ts` fills when the session store opens.

The paste also bypasses the per-line submission heuristic: a paste containing `\n` produces multi-line buffer content, it does NOT submit on the first newline.

## Stage 2: bare-Esc disambiguation

Esc (`\x1b`) is the lead byte of every CSI escape sequence (`\x1b[A`, `\x1b[200~`, …). When we see a lone `\x1b` in `pending`, we cannot tell yet whether it's "user pressed Esc and stopped" or "more bytes are en route across a second stdin chunk".

Strategy: arm a `bareEscapeMs`-ms timer. If no follow-up bytes arrive before it fires, treat the byte as a true bare Esc and route it to `AbortBus.requestAbort`. Default 20ms - short enough to feel instant, long enough to swallow the cross-chunk gap on typical terminals.

This is why pasted text starting with `\x1b` followed by `[A` (raw escape sequence) reads as an arrow key on hosts that don't bracket the paste: the second chunk arrives well within 20ms and the FSM never fires.

## Stage 3: `InputCaptureStack`

Source: `src/input/input-capture-stack.ts`. A LIFO stack of transient input claimers that sits in FRONT of the durable hook chain.

```ts
const dispose = inputCaptureStack.push({
  onKey(key: NormalizedKey): "claimed" | "not-claimed" { … }
})
// when overlay closes:
dispose()
```

Why this exists (and why it's not the `editor.key` hook chain):

| Hook chain | Capture stack |
|---|---|
| **Durable** subscribers - lifetime spans the session | **Transient** captures - open and close mid-session |
| Static `priority` declared once at registration | LIFO: top of stack claims first |
| Plugins with manifest entries | Host countdown, confirm modals, no manifest |
| Examples: history, slash-menu, autocomplete | Host countdown (`ctx.countdown`, some seconds mid-turn), future "save changes? [y/N]" |

Two overlays may be open at once. The one that opened LAST should close FIRST. A priority chain can't express "most recently pushed" without ad-hoc fiddling. The stack is the smallest abstraction that gets this right.

Safety contract (from the source):

- **Single source of truth**: module-level singleton `inputCaptureStack` shared by `EditorController` (consumer) and any push-side caller. Tests construct a fresh `InputCaptureStack` and inject it.
- **Out-of-order release is safe**: removing a capture from the middle of the stack does not disturb the others. Needed when the slash-menu was below the host countdown but the user pressed Enter on the menu (closing it) before the countdown elapsed.
- **Handler errors are absorbed**: a throwing handler is logged (best-effort) and treated as "did not claim", so a buggy capture cannot trap subsequent ones or wedge the dispatch loop.

### Capture-stack key alphabet

A capture handler gets one canonical key name per key (`CaptureHandler` in `src/input/input-capture-stack.ts`). The names are the `editor.key` names: `Escape`, `Enter`, `Tab`, `ArrowUp`, `ArrowDown`, `Ctrl+R`. The alphabet also holds `Ctrl+X`, the default promote key (`keys.promote`, `src/config/terminal-config.ts`). One physical press arrives in one of three forms. `parseChordKey` (`src/input/key-codec.ts`) decodes all of them to the same chord:

| path | sequence |
|---|---|
| legacy (no extended keys, Terminal.app, screen, mosh) | `\x18` |
| kitty flag 1, tmux `extended-keys-format csi-u` | `\x1b[120;5u`, also `;5:1u` (press), `;69u` (CapsLock), `;133u` (NumLock) |
| xterm modifyOtherKeys=2, tmux extended-keys with format xterm | `\x1b[27;5;120~` |

Rules: the key is `code 120` with ctrl and no alt or shift. Lock bits are ignored. Only a press counts: repeat (`:2`) and release (`:3`) decode with their event type, and the caller must ignore them. Ctrl+Shift+X, Ctrl+Alt+X and Alt+X are other chords. A configured key (for example `ctrl+y` or `alt+x`) uses its own name (`Ctrl+Y`, `Alt+X`, `chordName`). These names go to the capture stack only. They never reach the `editor.key` hook chain.

Until a capture handler claims it, Ctrl+X is a no-op in the editor: no insert, no newline, no submit. Inside a bracketed paste, `\x18` is dropped by the paste sanitizer like any C0 control, and is never a key (`src/editor/key-dispatch.ctrl-x-noop.test.ts`).

The capture step is in `src/editor/key-dispatch.ts` (`claimChord`). A letter chord with no editor action (all but `BOUND_CHORDS` in `src/editor/key-dispatch.ts`: Ctrl+A/C/D/E/K/R/U/V/W and Alt+B/F/M) goes to the capture stack under its chord name, on a press only, and is then dropped, claimed or not. It runs in the byte path before the overlay swallow of control bytes, in the meta-prefix path (`\x1b<letter>`), and in the CSI-u and modifyOtherKeys path. Up and Down go to the capture stack before queue navigation and the `editor.key` hook. While a modal overlay owns the input line, printables and Backspace also go to the capture stack first, so a host overlay (`/jobs`) can push a capture.

The live jobs UI (`src/jobs/live-jobs-ui.ts`) pushes the `host:promote` capture only while a promotable call runs or focus mode is open. One promotable call: the key promotes it. Two or more: the first press opens focus mode (Up and Down move the `›` marker, the key promotes the focused call, Esc and EscapeEscape close it). Enter and typed letters still reach the editor.

## Stage 4: `editor.key` hook chain

The plugin facade. Subscribed via a plugin's manifest:

```ts
// plugin manifest
hooks: ["editor.key"]

// plugin code
hooks.on("editor.key", (key) => {
  if (key.name === "up" && this.isHistoryShortcut(key)) {
    this.cycleBack()
    return "halt"
  }
  return "pass"
})
```

Ordered by static `priority`. Loaded once at session start; lifetime spans the session. The chain is sequential - a `"halt"` short-circuits the rest of the chain (and the abort-quit FSM after it).

## Stage 5: abort-quit FSM

Source: `src/bus/abort-quit-fsm.ts`. The only place that can request an abort or quit. Inputs: Esc (after bare-Esc disambiguation passes the chain unclaimed), Ctrl+C, plain text. Outputs:

- **default text** → `EditorBuffer` mutation → `repaint`
- **Esc / Ctrl+C** with no pending state → first press: warn ("press again to ..."), arm the footer with `setFooterLayer(FOOTER_LAYER_ARMED, ...)`
- **Esc / Ctrl+C** with armed state → fire `cancel` or `quit` event

The two-press requirement is intentional: a single accidental Ctrl+C must not kill the REPL mid-thought. The armed state self-disarms after a few seconds or any non-abort keystroke.

## Editor-side modes

`RawInput` (`src/input/input.ts`) has three lifecycle states. Note: `RawInput` is the legacy mount-per-read implementation; `EditorController` is the persistent replacement that shares the same key parsing.

| State | Description |
|---|---|
| `"idle"` | no listeners installed; raw mode off (default) |
| `"ambient"` | persistent stdin ownership; only global shortcuts (mode cycling, Ctrl+C) are processed. Used between turns AND while a turn is streaming so the user can prepare the next turn (e.g. cycle into ASK mode) without waiting for the response to finish. |
| `"reading"` | full input editing. Set transitionally inside `read()` |

`EditorController` is essentially `"reading"` permanently from the moment `start()` is called until `stop()` or process exit. Mode cycling lives in `editor.key` hooks driven by `ModeManager`.

## Mode clear (Backspace on an empty prompt)

Backspace or Delete on an empty prompt clears the active mode. `KeyDispatcher.deleteKey()` (`src/editor/key-dispatch.ts`) calls the handler from `EditorController.setModeClearHandler`.

These encodings trigger it:

- `\x7f` (byte Backspace)
- `\x1b[3~` (forward Delete)
- CSI-u `\x1b[127u` (kitty Backspace), press only

These do not trigger it:

- Ctrl+D, Ctrl+W, Ctrl+U
- Alt+Backspace (`\x1b[127;3u`)
- kitty repeat (`:2`) and release (`:3`) events

The buffer must be strictly empty before the key (one line, no text). A key that removes text never fires, also when it removes the last char or a paste chip. All of these guards must pass:

- No overlay owns the input line.
- The key did not dismiss the armed quit modal. That key only closes the modal.
- The hold guard is clear: `HOLD_GUARD_MS` (600 ms, above the default macOS initial key-repeat delay of 375 ms) since the last delete. A key that the guard eats, or that dismissed the armed quit modal, starts or extends the guard. Thus a held Backspace that empties the buffer never also clears the mode. The guard uses time because kitty flag 1 gives no repeat events.
- The submit-queue nav overlay does not claim the key (`tryQueueNav`).
- No `editor.key` listener halts the key. The ask-user modal halts every key, so it blocks the clear. A listener that only observes sees `"Backspace"` or `"Delete"`. A delete that removes text does not go to the hook.

## Terminal capability flags enabled at start

```
ESC[?2004h           bracketed paste on
ESC[>1u              kitty keyboard protocol on (flag 1: disambiguate only)
ESC[>4;1f            xterm formatOtherKeys = 1 (CSI escape per non-printable)
ESC[>4;2m            xterm modifyOtherKeys = 2 (modifiers reported on all keys)
```

These give us:

- Distinguishable Ctrl+I vs Tab, Ctrl+M vs Enter, etc.
- Modified function keys (Shift+Tab, Ctrl+ArrowLeft)
- Atomic paste handling

The kitty level is deliberately flag 1, not 31. Flag 8 ("report all keys as
escape codes") makes the terminal send a sequence for a bare Shift / Alt press
and flag 2 adds release events. The editor ignores both, but iTerm scrolls to
the prompt whenever it sends input, so a lone modifier press jumped the user
out of scrollback. With flag 1, modified keys (Shift+Enter, Alt+Enter, Alt+m,
Ctrl+C, Esc) still arrive as CSI-u and plain keys stay legacy bytes.

All flipped off in `emergencyRestore()` and on `stop()`.
