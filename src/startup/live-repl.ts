/**
 * Live-area REPL boot for the CLI entry point.
 *
 * Builds the full interactive TTY stack — terminal capability probes
 * (DEC 2026 synchronized output, Nerd-glyph cell width), the
 * {@link Compositor}, the {@link StdioInterceptor}, the
 * {@link EditorController} with paste/clipboard/draft wiring, resize
 * fan-out, and the optional Auto-ASK controller — then hands control
 * to `runRepl` with the live area enabled.
 *
 * Split out of `src/index.ts` to keep that file under the `max-lines`
 * lint budget. Behavior is byte-identical to the previous inline
 * block; only the location changed.
 *
 * @module startup/live-repl
 */

import type { AuthResult } from "@minimal-agent/core/host/auth"
import { getGlobalEventBus } from "@minimal-agent/core/host/global-bus"
import { getSessionId } from "@minimal-agent/core/host/session-id"
import { sidebandOf } from "@minimal-agent/core/host/sideband"
import { AutoAskController } from "@minimal-agent/core/host-kit/auto-ask"
import type { ModeManager } from "@minimal-agent/core/host-kit/modes"
import type { PluginLoader } from "@minimal-agent/core/host-kit/plugin-loader"
import type { ResolvedLiveAreaSlot } from "@minimal-agent/core/plugin-api/types/plugin"
import { isDebugRequested } from "../cli/debug-gate.ts"
import type { ProxyFlagForm } from "../cli/parse-argv.ts"
import type { CliUserConfig } from "../config/terminal-config.ts"
import type { ChipRegistry } from "../paste/chip-registry.ts"
import { clipboardText } from "../paste/clipboard.ts"
import { createMediaPasteHook } from "../paste/media-paste.ts"
import { cliPasteChain } from "../paste/paste-chain.ts"
import type { ReplAgentLike, runRepl } from "../repl.ts"
import type { Spinner } from "../ui/spinner/index.ts"
import {
  attachCacheSummaryRows,
  readThinkingHistoryStatus,
} from "../ui/status/cache-summary-row.ts"
import { attachLiveAreaRequestDumpIfWanted } from "../ui/status/debug-dump-live.ts"
import type { StatusSpinnerTheme } from "../ui/status/line-renderer.ts"
import type { ScrollbackDiagnosticSink } from "../ui/status/scrollback.ts"
import { c } from "../ui/style/ansi.ts"
import { createReplyFilter } from "../ui/terminal/reply-filter.ts"
import {
  cliTerminalSignals,
  type TerminalFacts,
  type TerminalSignalHost,
} from "../ui/terminal/terminal-signals.ts"
import { attachRetryChainTurnEnd, routeDiagnosticsThroughCompositor } from "./diagnostic-sinks.ts"
import { attachWorkFeed } from "./work-feed.ts"

/** Inputs for {@link runLiveAreaRepl}. */
export interface LiveAreaReplOptions {
  /** The constructed agent / InteractiveSession the REPL drives. */
  agent: ReplAgentLike
  /** The `runRepl` entry from `../repl.ts` (passed in to avoid an import cycle). */
  repl: typeof runRepl
  /** Resolved formatter argv, or `undefined` for raw output. */
  formatterCmd: string[] | undefined
  /** The session's auth result (threaded into the REPL status line). */
  auth: AuthResult
  /** Optional status spinner preset instance. */
  spinner: Spinner<StatusSpinnerTheme> | undefined
  /** Raw CLI args (read for `--show-hidden-chars`). */
  args: string[]
  /** The loaded user config (nerdGlyphCells, autoAsk). */
  userConfig: CliUserConfig
  /** The mode manager, or `null` when no plugin modes loaded. */
  modeManager: ModeManager | null
  /** True when any plugin contributed tools / prompt / modes. */
  hasPlugins: boolean
  /** The plugin loader (hooks facade for the editor). */
  loader: PluginLoader
  /** Live-area slots from the CLI plugin UI loader (S35). */
  liveAreaSlots: readonly ResolvedLiveAreaSlot[]
  /** Unsent draft restored from a resumed session, or `null`. */
  pendingDraft: string | null
  /**
   * The Warning+ scrollback sink from startup, or `null` when this run has none.
   * The REPL routes it through the compositor, so a `⚠ warn` block starts on a
   * row of its own instead of joining the open row of a streaming response.
   */
  scrollbackSink: ScrollbackDiagnosticSink | null
  /**
   * The chip registry (D2). Default: `cliPasteChain().chips`, the process
   * registry. The editor shows each inline sideband node as a chip.
   */
  chips?: ChipRegistry
  /** The terminal signal host. Default: `cliTerminalSignals()`, which `ctx.terminal` also uses. */
  terminal?: TerminalSignalHost
  /** The proxy flag form of this run, for the resume hint at exit. */
  proxyFlagForm: ProxyFlagForm | undefined
}

/**
 * Probe the terminal, assemble the compositor + editor + interceptor
 * stack, and run the live-area REPL until exit. The interceptor is
 * uninstalled and the resize listener removed on the way out, even
 * when the REPL throws.
 */
export async function runLiveAreaRepl(opts: LiveAreaReplOptions): Promise<void> {
  const {
    agent,
    repl,
    formatterCmd,
    auth,
    spinner,
    args,
    userConfig,
    modeManager,
    hasPlugins,
    loader,
    liveAreaSlots,
    pendingDraft,
    scrollbackSink,
  } = opts
  const chips = opts.chips ?? cliPasteChain().chips
  const sideband = sidebandOf(loader)
  const { Compositor } = await import("../ui/compositor.ts")
  const { EditorController } = await import("../editor-controller.ts")
  const { StdioInterceptor } = await import("../ui/stdio-interceptor.ts")
  const { detectSynchronizedOutput } = await import("../ui/term-caps.ts")
  const { probeNerdGlyphCells, setNerdGlyphCells } = await import("../terminal/nerd-glyph-width.ts")
  const pasteChain = cliPasteChain()
  const terminal = opts.terminal ?? cliTerminalSignals()
  const terminalFacts: TerminalFacts = {
    env: process.env,
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  }

  // Probe the terminal for DEC mode 2026 (synchronized output) BEFORE
  // creating the editor. Detection puts stdin into raw mode briefly,
  // sends a DECRPM query, and parses the reply. If the terminal supports
  // it, the Compositor wraps each redraw batch in BSU/ESU so the user
  // sees a single atomic frame instead of erase→write→redraw flicker.
  // Any typeahead bytes that arrived during the probe are saved and
  // re-emitted to the editor below so a fast-typing user doesn't lose
  // a keystroke. Disabled (and detection is skipped) when MINIMAL_AGENT_NO_SYNC=1.
  const syncProbe =
    process.env.MINIMAL_AGENT_NO_SYNC === "1"
      ? { syncOutput: false, unparsed: "" }
      : await detectSynchronizedOutput(process.stdin as any, process.stdout as any)

  // Resolve PUA Nerd-Font glyph cell width. Precedence:
  //   env MINIMAL_AGENT_NERD_GLYPH_CELLS  >  config.nerdGlyphCells  >  probe
  //
  // The env / config values "1" and "2" force the width without probing.
  // "auto" (or unset) runs the probe; on probe failure / non-TTY / inside
  // tmux the module default (`1`) survives. We re-use stdin in raw mode
  // here -- detectSynchronizedOutput already raw'd it -- and chain the
  // probes with `alreadyRaw: true` so we don't double-toggle.
  const envCells = process.env.MINIMAL_AGENT_NERD_GLYPH_CELLS
  const cfgCells = userConfig.nerdGlyphCells
  let nerdProbeUnparsed = ""
  if (envCells === "1" || cfgCells === 1) {
    setNerdGlyphCells(1)
  } else if (envCells === "2" || cfgCells === 2) {
    setNerdGlyphCells(2)
  } else if (envCells === undefined || envCells === "auto" || cfgCells === "auto") {
    const r = await probeNerdGlyphCells(process.stdin as any, process.stdout as any, {
      alreadyRaw: true,
    })
    nerdProbeUnparsed = r.unparsed
    // r.cells is null on failure → module-level default (`1`) is preserved.
  } else if (envCells === "0" || envCells === "off" || envCells === "false") {
    // Treat falsy values as "skip probe, keep default" -- matches
    // MINIMAL_AGENT_NO_SYNC's stance for the sync probe.
    // (No-op: setNerdGlyphCells not called.)
  } else {
    // Unrecognized value: fall through to probe (don't break startup on a typo).
    const r = await probeNerdGlyphCells(process.stdin as any, process.stdout as any, {
      alreadyRaw: true,
    })
    nerdProbeUnparsed = r.unparsed
  }

  // Two-phase wiring: the StdioInterceptor needs a compositor to forward
  // intercepted writes to, and the Compositor needs an output that
  // bypasses the interceptor (so its own escape sequences don't recurse).
  // We give the compositor an adapter whose write() goes through the
  // interceptor's raw-write escape hatch when available.
  let interceptorRef: import("../ui/stdio-interceptor.ts").StdioInterceptor | null = null
  const compositor = new Compositor({
    output: {
      isTTY: process.stdout.isTTY,
      get columns() {
        return process.stdout.columns
      },
      get rows() {
        return process.stdout.rows
      },
      write: (s: string) => {
        if (interceptorRef) {
          return interceptorRef.rawStdoutWrite(s) as boolean
        }
        return process.stdout.write(s)
      },
    } as any,
    syncOutput: syncProbe.syncOutput,
  })
  const interceptor = new StdioInterceptor(compositor)
  interceptorRef = interceptor

  const continuationPrompt = process.env.MINIMAL_AGENT_CONTINUATION_PROMPT ?? "  "
  const showHiddenCharsInit =
    process.env.MINIMAL_AGENT_SHOW_HIDDEN_CHARS === "1" ||
    args.includes("--show-hidden-chars") ||
    (modeManager?.editorShowHidden() ?? false)
  // Only a terminal probe has replies. With no probe, the editor reads
  // `process.stdin` itself. Each `ui.setup` ran before, so a plugin that wants
  // the probe has asked for it.
  const replyFilter = terminal.wantsProbe(terminalFacts)
    ? createReplyFilter(process.stdin, { onReply: (reply) => terminal.onReply(reply) })
    : undefined
  const editor = new EditorController({
    ...(replyFilter ? { stdin: replyFilter } : {}),
    prompt: `${c.bold(c.pink("❯"))} `,
    continuationPrompt,
    compositor,
    maxLiveHeight: () => Math.max(2, Math.floor((process.stdout.rows ?? 24) / 2)),
    showHidden: showHiddenCharsInit,
    // Pass the plugin hooks facade so the editor can emit `editor.key`
    // for ArrowUp / ArrowDown / Ctrl+R. Plugins (notably `history`)
    // subscribe via their manifest's `hooks` array. Null when no
    // plugins are loaded — the editor short-circuits the emit.
    ...(hasPlugins ? { hooks: loader.hooks() } : {}),
    // The process paste chain (made in main.ts before the plugin UI loads).
    pasteHooks: pasteChain.hooks,
    // Atomic chips (D2): the buffer keeps the codec form, the editor paints
    // and moves each inline node as one chip. No codec: no spans.
    spanSource: (line) => chips.spansOf(line, sideband),
  })
  // A chip label registered later (D3 plugins) changes the spans. Repaint too,
  // so a draft already on screen shows the new label.
  // Note: a submit with show-hidden on commits the raw tag text to scrollback.
  const disposeChipWatch = chips.subscribe(() => editor.refreshSpans())
  // Media ingestion: the media paste hook (priority 90, src/paste/media-paste.ts).
  // A dropped image path (or, on Linux, a blank paste while an image sits on
  // the clipboard) becomes a `[Image #id WxH size]` token instead of literal
  // text. A blank paste with no sync image defers to the async native reader
  // (Ghostty sends no text for an image); a failed read is a
  // `media.clipboard_failed` warning. The submit path (agent.run) resolves
  // the token to an image block. The plugin text resolver owns the media
  // rejection text of a paste.
  const pasteText = hasPlugins ? loader.syntheticText() : undefined
  const disposeMediaPaste = pasteChain.hooks.register(
    createMediaPasteHook(pasteText ? { text: pasteText } : {}),
  )
  // Ctrl+V: pull the system clipboard ourselves. The editor runs the chain on
  // "" first (a sync clipboard image), then on this text, then the async
  // image read when the text is empty. This covers terminals/OSes where
  // Cmd+V is swallowed and never reaches us.
  editor.setClipboardPasteHandler(clipboardText)
  // Restore the unsent draft (if any) into the editor buffer. This is
  // the resume-time twin of the abort-flow's setBuffer call in the REPL
  // (search "setBuffer" in the abort branch under `src/host/`) — same visual
  // idiom: the user sees a populated input with their text, cursor at
  // end, ready to edit or press Enter. The corresponding hint line
  // above the editor was emitted as part of the resume block (see
  // `pendingDraft` handling in `main()`). Safe before
  // `editor.start()` because `setBuffer` only paints when
  // `this.started` is true; the buffer state is captured and the
  // first repaint shows the prefilled text.
  if (pendingDraft !== null) {
    editor.setBuffer(pendingDraft)
  }
  // Keep show-hidden in sync with mode changes: a mode with
  // `editorShowHidden: true` overrides the env-var/flag baseline.
  if (modeManager) {
    const showHiddenBase =
      process.env.MINIMAL_AGENT_SHOW_HIDDEN_CHARS === "1" || args.includes("--show-hidden-chars")
    modeManager.subscribe((_active) => {
      editor.setShowHidden(showHiddenBase || (modeManager.editorShowHidden() ?? false))
    })
  }
  const onResize = () => {
    compositor.notifyResize()
    editor.notifyResize()
    // Broadcast on the plugin event bus so live-area slots that
    // declare `refreshOn: ["terminal.resize"]` can re-fire their
    // handler off-cycle and reflow. We pass the new cols/rows in
    // the payload for any plugin that wants to skip a refresh when
    // only one dimension changed.
    //
    // This is the "high-level resize notification" the quota-status
    // plugin subscribes to — it must NOT install its own
    // `process.stdout.on("resize", ...)` listener (low-level SIGWINCH
    // ownership lives here and only here, so the order of
    // `notifyResize()` → bus emit stays deterministic).
    const cols = typeof process.stdout.columns === "number" ? process.stdout.columns : 0
    const rows = typeof process.stdout.rows === "number" ? process.stdout.rows : 0
    getGlobalEventBus()?.emit("terminal.resize", { cols, rows })
  }
  process.stdout.on("resize", onResize)

  // Auto-ASK: silently flip into ASK mode when the editor buffer reads
  // like a question, revert on action verbs, never override a manual
  // Shift+Tab. Opt-out via `MINIMAL_AGENT_AUTO_ASK=0` or `autoAsk:false`
  // in the user config. Only wires up when an "ask" mode actually
  // exists in the active manifest set (otherwise: dead code).
  if (modeManager && modeManager.list().some((m) => m.id === "ask")) {
    const envOff = process.env.MINIMAL_AGENT_AUTO_ASK === "0"
    const cfgOff = userConfig.autoAsk === false
    if (!envOff && !cfgOff) {
      // Controller installs itself on the editor; the reference is intentionally
      // not retained — it lives until the editor is destroyed.
      void new AutoAskController(editor, modeManager, {
        logger:
          process.env.DEBUG === "1" ? (m) => process.stderr.write(`[auto-ask] ${m}\n`) : undefined,
      })
    }
  }

  // Tell the plugins when the agent works (`work.didChange`).
  const disposeWorkFeed = attachWorkFeed({
    editor,
    emit: (payload) => loader.hooks().emitAsync("work.didChange", payload),
    core: () => agent.agentCore?.() ?? null,
    sid: getSessionId,
  })
  // Attach the terminal signals when the editor started, one time. The editor
  // then has its signal handlers, so a signal cannot end the process between
  // the first byte and its cleanup. The prompt is also on the screen already.
  const startEditor = editor.start
  editor.start = () => {
    editor.start = startEditor
    editor.start()
    terminal.attach({ ...terminalFacts, write: (s) => interceptor.rawStdoutWrite(s) })
  }

  // Install AFTER the editor is built but BEFORE handing control to
  // runRepl: from this point on, every console.log / console.error /
  // direct stderr.write goes through the compositor and respects the
  // live area.
  interceptor.install()
  // The scrollback sink writes to stderr, which the interceptor now forwards as
  // `writeStream`: appended at the stream cursor, i.e. onto the open row of a
  // streaming response. Route it through `writeBlock`, which holds the block
  // until that row is complete.
  const restoreDiagnosticWriter = routeDiagnosticsThroughCompositor(scrollbackSink, compositor)
  // A turn end also ends each open retry chain of the scrollback sink, when
  // no recovery notice came (for example the turn paused or aborted).
  const disposeChainEnd = attachRetryChainTurnEnd(scrollbackSink, loader.hooks())
  // ONE scrollback row for the prompt-cache misses of a session, from the
  // `cache.didSummary` bus event (todo 009), not one row for every break and
  // not from the log severity. It also goes through `writeBlock`, never a
  // direct stdout/stderr write. A summary of another session (an in-process
  // sub-agent) is labeled.
  const sessionId = getSessionId()
  const disposeCacheSummaryRows = attachCacheSummaryRows(
    loader.bus(),
    (text) => compositor.writeBlock(text),
    {
      columns: () => process.stdout.columns,
      ...(sessionId ? { ownSessionId: sessionId } : {}),
      thinkingHistoryStatus: () => readThinkingHistoryStatus(agent.agentCore?.()),
    },
  )

  // `--debug`: paint each outgoing request above the live area. The TUI
  // subscribes to core's typed `llm.requestWillSend` channel only here, so
  // without `--debug` there is no subscriber and core builds no snapshot
  // (zero cost). The plain-text `transport.request-dump` rows that the log
  // sink re-emits go to the file log only: the footer skips Debug, scrollback
  // drops anything above Warning, and the stderr mirror is off in interactive
  // mode (a raw fd 2 write tears the live area). So each request paints once.
  // The gate is the shared `--debug` / `DEBUG=1` rule (`cli/debug-gate.ts`),
  // the same rule that makes `opts.debug` for the startup sinks.
  const dumpHandle = attachLiveAreaRequestDumpIfWanted(
    compositor,
    isDebugRequested(args, process.env),
    { origins: loader },
  )

  try {
    await repl(agent, {
      formatterCmd,
      auth,
      spinner,
      useLiveArea: true,
      compositor,
      editor,
      // Forward typeahead bytes captured by EITHER probe (DECRPM and the
      // Nerd-glyph CPR probe) so a fast-typing user's first keystroke
      // isn't lost. Order: sync probe first (ran first), then nerd probe.
      initialStdinBytes: syncProbe.unparsed + nerdProbeUnparsed,
      // Threaded into the goodbye banner's `--resume <id>` hint. Empty
      // string when not yet initialized; runReplLiveArea degrades the
      // closer copy in that case.
      sessionId: getSessionId(),
      scrollbackSubmittedAt: userConfig.scrollback?.submittedAt,
      liveAreaSlots,
      proxyFlagForm: opts.proxyFlagForm,
    })
  } catch (err) {
    terminal.detach({ crash: true })
    throw err
  } finally {
    // First: the terminal is clean before all other work. It ignores a second call.
    terminal.detach()
    disposeWorkFeed()
    // Unsubscribe before the compositor inside runReplLiveArea goes away.
    dumpHandle?.dispose()
    disposeMediaPaste()
    disposeChipWatch()
    disposeCacheSummaryRows()
    disposeChainEnd()
    restoreDiagnosticWriter()
    interceptor.uninstall()
    process.stdout.off("resize", onResize)
  }
}
