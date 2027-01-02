---
project: "minimal-agent-cli"
title: "Changelog"
type: changelog
status: living
scope: cli
working-dir: "."
created-at: "2026-08-07T13:45:26-0400"
updated-at: "2027-01-02T06:18:59-05:00"
format: "Keep a Changelog (pragmatic, date-stamped)"
---

# Changelog

All notable changes to the **minimal-agent-cli** terminal and process host are
documented here. This repository is the Program 3A scaffold for MA-394837: the
terminal client is being moved out of `minimal-agent-core` into this repo
(cutover lands at Program 3B).

## [Unreleased]

### Changed: startup header

2027-01-02: The startup header shows `plugins` and not `tools`. Each plugin that gives tools has a sub-row with its tools. Core tools are in the group `built-in`, and the tools of a skill are in a group such as `Skills: mail`. A tool with no known owner is in the group `other`. The sub-row `no tools` lists the other loaded plugins.

### Fixed: Intercom and context overflow

2027-01-02: A busy session keeps one pending wake per source and key. Queue previews use a bounded prefix. If a retry overflows without progress, the CLI restores typed input and reports failed plugin prompts separately. A restart preserves retry and wake metadata.

### Added

1. 2027-01-01: **Report a completed turn with no answer.** Text mode warns on stderr.
   `json` and `stream-json` emit `reply_empty` and set `emptyReply: true` on the result.
   `open-responses` includes `reply_empty` in `metadata.notice`. Exit codes stay the same.
   The terminal UI shows the warning only when no tool ran.

- 2027-01-01: **A new rewind with undo, off by default.** `MINIMAL_AGENT_REWIND_UX=1` turns
  it on. `Esc Esc` or `/rewind` opens a list of your typed prompts above the editor. A strip
  shows what goes away and what stays. `Enter` puts a prompt in the editor and removes
  nothing. The next `Enter` rewinds and sends. `Esc` goes back one step. `/undo` brings a
  removed chat back, and saves the current chat first. No saved copy is deleted
  automatically. After an act that sends nothing, typed prompts in the queue wait for your
  next prompt. Reports and scheduled prompts are still delivered. An `Enter` that runs an
  act does nothing for 250 ms after the previous `Enter`. When another process rewound the
  session, this one sends nothing more and keeps your text. Three changes apply also with
  the switch off. (1) A `rewind`, `undo` or `history-edit` line that comes from an inject or
  a schedule is refused with one notice. (2) `--resume <short id>` no longer fails as
  "ambiguous" because of saved copies of the session: a copy matches only a target that
  contains `-backup-` or ends with `-backup`. (3) Each new `user` record of a session can
  have an `origin` field that tells who wrote the text, and the queue file keeps the
  `source` of each prompt. Known limits: files on disk never go back, and the screen names
  the files that stay changed. The check for another process needs a file system with
  stable inode numbers. No test covers 2 processes that take one stale lock in the same
  instant. Needs the core and the plugins of the same release.
- 2027-01-01: **A busy session keeps the newest pending check per recurring schedule.**
  The `latest` policy keeps the original queue position and counts repeated triggers.
  Use `--delivery all` to queue every check in order. Cancellation removes only the
  pending `latest` check. It leaves active work and queued `all` checks intact.
- 2027-01-01: **A plugin can show the status of the agent in the terminal.** The `ui.setup`
  context has the new field `ctx.terminal`, for a plugin with a `ui:osc:<code>` permission.
  The CLI checks each sequence, keeps it out of the screen frames, and resets the terminal at
  exit, after a signal and after a crash. It can ask the terminal for its name and its
  OSC 7501 support, and it removes the answers from the input. With no such plugin, the CLI
  sends no new byte. The codes are in the README of `ma-terminal-plugin`.
- 2027-01-01: **Plugins can see when the agent works and when it waits for an answer.** The
  live REPL emits `work.didChange` for each turn and each compact, before the start hooks,
  and `wait.didChange` for a question to the user. Needs the core of the same release.
  Known limits: in the first 2 s at most, a key that comes 25 to 65 ms after ESC can be lost
  or changed. When the CLI ends before the terminal answers, the answer can show as text at
  the shell prompt. It runs no command.
- 2027-01-01: **`--help` shows the new OpenAI settings.** ENVIRONMENT has 3 new rows:
  `MINIMAL_AGENT_OPENAI_WEBSOCKET`, `MINIMAL_AGENT_OPENAI_CHATGPT_UPLOADS` and
  `MINIMAL_AGENT_FILES_API_THRESHOLD_BYTES`. The Anthropic plugin also reads the last one.
  The README has the same settings, and says that `MINIMAL_AGENT_TRANSPORT=fetch` turns the
  WebSocket off. Needs the plugins of the same release.
- 2027-01-01: **`--help` lists the real plugins and 12 more variables.** PLUGIN NOTES had a
  fixed list with 15 of the plugins that are on, and 3 of the 6 that ship disabled. Now the
  `Enabled` and `Disabled` rows come from the plugins that help finds, with your config,
  env and flags. `Enabled` shows the number of plugins, and `--help --all` and
  `--help --json` show the names. ENVIRONMENT has new rows, for example `MINIMAL_AGENT_HOME`,
  `MINIMAL_AGENT_AUTH_FILE` and `MINIMAL_AGENT_MAX_CONCURRENT_TOOL_CALLS`. No setting
  changed.

### Fixed

- 2027-01-01: **The status of the agent stays in iTerm2 after a `cd`.** iTerm2 removes
  `idle`, `working` and `blocked` when a directory (OSC 7) comes. The CLI now sends the
  present status directly after each directory: at the start, after a `cd` and after SIGCONT.
  It does not send `done` or `error` a second time. `ctx.terminal` has the new code 0, the
  title of the tab and the window. At exit, after a signal and after a crash, both titles
  come back in a terminal with a title stack. In a terminal without one, the CLI sends an
  empty title, and the shell sets its title again. Codes 0 and 2 have one owner.
- 2026-12-31: **`/compact remote`, and `/compact` in the plain REPL, no longer lose the old
  context with no message.** With an OpenAI model the context was lost, and with each other
  provider only the last messages stayed. Now the model writes a summary, as with
  `/compact local`. This uses one model request of your quota (more if the request must be
  sent again). When the summary request fails, the history does not change. When a send
  policy denies the request, or the model is unknown, only the last messages stay, as
  before. `/compact` now names that cause first, also for `/compact remote`.
- 2026-12-31: **`/compact` in the plain REPL says what happens.** It says when there is no
  summary and why, and when the summary does not have all older messages. When the quota is
  used up, one line gives the reset time. Ctrl+C stops this wait and keeps the history.
- 2026-12-31: **The `open-responses` stream has no blank line inside a continued answer.**
  For a provider that sends no text deltas, when a continued reply had text and then a tool
  call, the SSE text had a blank line in the middle of the answer. Now it is the same text as
  in the JSON object.
- 2026-12-31: **A one-shot run that ends at the output limit says so.** The `stopReason` of
  the `result` line (`json`, `stream-json`) was null, or the one of an earlier reply, for
  example `tool_use`. Now it is `max_tokens`. With `open-responses`, the reason in
  `incomplete_details` changes from `interrupted` to `max_output_tokens`. A run that a cut
  model stream ended has the `stopReason` null, not the one of an earlier reply. The exit
  codes do not change: the output limit still exits 0.
- 2026-12-31: **A retry after an empty reply says so.** The status row and the human
  progress line say "the server sent an empty reply" in place of the cause code. This
  helps when the URL of an endpoint is wrong. The text of each other retry is the same.
  With `json` and `open-responses`, the line now goes to stderr: the first retry of a
  turn, then one line at most each 2 minutes. A retry after a reply that closed before
  its end gives this line too, with its cause code. Stdout does not change.
- 2026-12-31: **A one-shot run that ends because its model stream was cut exits 1, not
  0.** This applies to each provider that reports a cut stream, for example OpenAI,
  Anthropic, Antigravity, Grok, Meta, OpenCode, Cursor and Ollama. A generic endpoint
  reports each cut only with the format `openai-chat-delta`. With
  `openai-chat-completions`, a text that ends with no end mark is accepted: the run
  exits 0 with the notice `stop_reason_unknown`, because some servers send no mark. A
  cut inside a tool call is still a cut there. A run that continues after a cut and
  completes still exits 0. One line on stderr says that the answer is incomplete.
  Completed tool calls and file changes remain. The final `result` line of `json` and
  `stream-json` has the new field `truncatedReason: "interrupted_text"`. With
  `open-responses`, the reason in `incomplete_details` changes from `interrupted` to
  `stream_interrupted`.
- 2026-12-31: **A one-shot run that ends as `failed` exits 1, not 0.** This applies when
  the same tool call fails again and again (`repeated_tool_error`), and when a
  `tool.didBatch` hook halts the run. The text route now writes the reason to stderr as
  one `error: ...` line. `json`, `stream-json` and `open-responses` already had the
  reason, and their format does not change. A failed run gets no schema check and no
  schema retry. The exit codes of an abort, the `max_tokens` cap and SIGTERM do not change.
- 2026-12-31: **The final answer of a one-shot run has all its pieces.** When the output
  limit or a cut stream ended a reply and the run continued it, the `text` of the `result`
  line (`json`, `stream-json`) had only the last piece. The `--output-schema` check read
  that piece, so a good answer could fail. Now both get the full answer. With
  `open-responses`, the pieces join with no blank line between them. Text from before a
  tool call is still not in the `result` line, also when the reply ended inside that call.
  This last case needs a core that reports it (`droppedToolCall`). When the joined answer
  does not match the schema and the last reply alone does, the last reply is the answer in
  `text` and in `output`.
- 2026-12-31: **A one-shot run whose last reply is incomplete exits 1, not 0.** This
  applies when the context window is full, when the provider pauses the turn, and when
  a Responses reply is incomplete for a reason that is not known. One line on stderr
  gives the cause. `truncatedReason` and `incomplete_details` have the new values
  `context_window_exceeded`, `pause_turn` and `response_incomplete`. A reply with an
  unknown stop reason, or with none, still exits 0. The text mode now writes a warning
  to stderr, `json` and `stream-json` have the notice `stop_reason_unknown`, and
  `open-responses` has it in `metadata.notice`. The TUI shows both cases.
- 2026-12-31: **One function decides the exit code of a one-shot run.** It is
  `oneShotExitCode` in `src/oneshot/exit-code.ts`, and each output format uses it. The
  code is 1 when the last turn is `failed` or `waiting`, and when a cut stream or an
  incomplete reply made it `truncated`. It is 0 for `completed` and for the
  `max_tokens` cap, and with `json`, `stream-json` and `open-responses` also for
  `aborted`, as before. A failed `--output-schema` check still exits 1, and
  SIGTERM still exits 143.
- 2027-01-01: **The help and the README tell the exit codes and the retries.**
  `minimal-agent --help` has two new groups at its end, in LEARN MORE: the exit codes of
  a one-shot run (0, 1, 2, 130, 143), and which failures are sent again and how many
  times. `--help --json` has them too. The README has the same facts in "Exit codes and
  retries".
- 2026-12-31: **A summary that fails or is cut no longer replaces the history.** When
  the summary of `/compact` is not complete or its request fails, the history does not
  change. The error gives the reason and the ways out: try again, use `/compact tail`
  (no model call), or change the model. When the context is full and the provider has no
  compaction, or it fails, the run continues with the last messages, and one warning
  says how many stay and where the full transcript is. When an automatic summary fails,
  one warning says so, and the next automatic summaries pause. With `-p`, the warnings
  go to stderr. `json` and `stream-json` have the notices `context_cut_no_summary` and
  `compaction_failed`, and `open-responses` has them in `metadata.notice`.
- 2026-12-31: **`/compact` says when its summary does not have all older messages.** The
  summary request has a size limit. When older messages do not fit, `/compact` shows how
  many are missing and where the full transcript is. An automatic compaction shows the
  same warning. With `-p`, it goes to stderr. `json` and `stream-json` have the notice
  `summary_input_cut`, and `open-responses` has `metadata.notice`,
  `metadata.omitted_messages` and `metadata.missing_chars`. When there is no text to
  summarize, no request goes out, the history does not change, and the error names
  `/compact tail`.
- 2026-12-31: **The TUI does not send a prompt for ever when the context stays full.**
  It compacts and sends the prompt again one time. When the context is still full with
  no progress, the prompt and the typed prompts that wait go back to the editor, and one
  line gives the ways out. A run that makes progress can recover again.
- 2027-01-01: **The exit test of the login refresh can connect only to localhost on macOS.**
  Before, its sandbox profile also permitted a connect to each other address. A new check
  makes sure that the profile refuses such a connect.
- 2027-01-01: **A stalled network no longer holds the start of the CLI.** The download of
  `mdstream` had no time limit, so a server that did not answer could stop the start. Now the
  headers and the body have 20 s together. After that, the CLI keeps an older copy or starts
  with plain output, and the warning gives the reason. `MINIMAL_AGENT_NO_BINARY_SETUP=1` now
  skips this download and the check for a newer release, as the README says. Before, the CLI
  ignored it here, and the tests that start the CLI could fail on a slow network.
- 2026-12-31: **`Edit` and `Write` keep their checks when the file records cannot be
  opened.** Before, the session continued with all Read checks off. Now the session starts
  with empty records, and each file needs a new Read before a change. One warning on stderr
  gives the path and the reason. This includes a session that a host resumes, for example
  through ACP. That case had no warning before. After a restart, a file with a similar name
  (a different white space character) also needs a new Read.
- 2026-12-31: **A resumed `Edit` shows the correct line numbers, and a resumed `Write` is
  not always "new file".** Before, the line numbers of a resumed Edit started at 1, and
  `replace_all` showed one change. Now each change has its line numbers. The preview has no
  unchanged lines around a change, because the session file does not store them. An Edit from
  an older version, or with more than 100 matches, shows the change one time with no line
  numbers. A Write on an existing file shows `file written` and the line counts. With
  `stream-json`, the `tool_result` line of a completed Edit or Write has these new fields in
  `data`: `v`, `matches` and `lines` for Edit, `v`, `added` and `removed` for a Write on a
  file with text, `v` and `newFile` for a new file. ACP gives the same data as `rawOutput`.
  The values are numbers, `true` and a list of numbers. A refused Edit has
  `data.reason`, which is a short code.
- 2026-12-31: **Text of a file can no longer control the terminal in a file preview.**
  Before, an escape sequence in a file could clear the screen or change the title. Now the
  previews of `Read`, `Grep`, `Glob`, `Edit` and `Write`, and the diagnostics below them,
  show each control character in a visible form, for example `␛`. Known limit: the output of
  `Bash`, the tool headers and the results of other plugin tools do not have this change.
- 2026-12-31: **Clearer `Edit` and `Write` diffs.** A very large Write shows only the start
  of the change, with the label `large change · only the start is shown` and no line counts.
  The file is written in full. A Write that changes only the final line break shows a diff.
  Changes that are near each other show no line two times. A removed line that starts with
  `--`, or an added line that starts with `++`, has the color of a change, not of a file
  header. When a diff has such a line, the full diff uses our own colors, so the colors can
  be a little different. The text and the line numbers are the same.
- 2026-12-31: **A one-shot run with JSON output shows one warning on stderr when the
  file records cannot be saved.** This applies to `json`, `stream-json` and
  `open-responses`. Before, the warning was only in the log. Stdout does not change.
- 2026-12-31: **The CLI saves a login refresh before it ends.** Before, a run that ended
  during a refresh could lose the login, and you had to sign in again. Now the CLI waits for
  an active refresh, 25 s at most. After 1.5 s it writes one line to stderr, and one more line
  if the refresh did not finish. Stdout does not change. A second Ctrl+C still ends the CLI at
  once. With no active refresh, there is no wait.

## [0.1.4] - 2026-12-28

### Security

- 2026-12-28: **The session index no longer gets the text of your prompts.** The
  CLI saves its command line in the session index (`index.jsonl`). The text of
  `--prompt` and `-p`, and a prompt with no flag, is now only its length, for
  example `[12 chars]`. This includes the tasks of sub-agents. Each other argument
  is cut at 256 characters, but the `--startup-profile` path stays whole. Old lines
  of the index do not change, and the session files still hold the prompts.

### Fixed

- 2026-12-28: **ESC and Ctrl+C stop a turn from its start.** Before, a key that
  came while a slow turn start hook ran was lost, and the request to the model
  went out. A second key after the hook stopped the turn. After a stop, the editor
  gets the text that you typed, not a text that a hook changed. Known limit: an ESC
  that arrives in the same read as Enter does not stop the reply.

### Changed

- 2026-12-28: **A one-shot run refuses the skill tools that change data.** A run
  with `-p` or piped input starts in the `ask` mode, and that mode now refuses
  each skill tool that declares `readOnly: false` or has no `readOnly` value. A
  script that needs such a tool passes `--mode none`, or allows that one tool in
  the config. The policy snapshot for plugins has the new field `writes`.

## [0.1.3] - 2026-12-27

### Security

- 2026-12-24: **The session index no longer gets your keys.** The CLI saves its
  command line in the session index (`index.jsonl`). The values of `--api-key`
  and `--proxy-speedup-key` are now `[REDACTED]`. The user, password, query and
  fragment are cut from the URLs of `--endpoint`, `--proxy-speedup-endpoint` and
  `--proxy-speedup-upstream`. An old index file can still hold these values.
  **If you used a key as a flag before, rotate it.**
- 2026-12-24: **With `--provider`, the delta proxy must use https.** The request
  carries your provider credential, so the CLI refuses a plain `http://` endpoint
  at the start. Plain http is permitted only for `localhost`, `*.localhost`,
  127.0.0.0/8 and `[::1]`. For a remote proxy with no https, use a local tunnel.
  Without `--provider`, nothing changes: plain http is still accepted there.

### Added

- 2026-12-25: **The agent does not stop at once when an MTPLX server refused its tool
  call.** The turn continues by itself one time, and a yellow line tells you so. If the
  server refuses again in the same turn, the agent stops, and a second line gives the
  reason code and says that the work is possibly not complete. Only the reason
  `undeclared_parameter` does this. `--output-format json` and `stream-json` give the two
  notices as `tool_calls_not_run_continuing` and `tool_calls_not_run_stopped`. The text
  output of `--prompt` shows no notices, as before.
- 2026-12-25: **The TUI tells you about `--thinking-history keep`.** When the removal of
  old thinking causes 3 or more cache misses that can be fixed, the cache summary row
  shows a hint below it. The hint gives the flag, the environment variable and the
  config key. It shows only when the model supports `keep`, the mode is `strip`, and no
  fallback is active. The default stays `strip`.
- 2026-12-24: **`--provider` works with the delta proxy.** With
  `--proxy-speedup-endpoint`, the CLI now keeps the provider, its stored
  credential (also with `--credential-name`), its headers and its model catalog,
  and sends the chat requests through the proxy. The model must use Chat
  Completions. The upstream is the URL of the provider, or
  `--proxy-speedup-upstream`. Without `--provider`, nothing changes. Tested
  live with `opencode-go` through a local build of the proxy. A deployed proxy
  and an OAuth refresh were not tested.
- 2026-12-24: **Two messages tell you what to do with the delta proxy.** With
  `--provider`, `--api-key` and no stored credential, the error says to remove
  `--provider`. When the upstream replies 400 or 401 to a native provider, a
  line says that the proxy is possibly 0.2.3 or older. The cause can also be a
  wrong credential or a bad request. The JSON events and ACP do not have
  this line.

### Changed

- 2026-12-24: **Breaking: `--provider X --proxy-speedup-endpoint E --api-key K`
  now keeps provider X and ignores K.** Before, the endpoint replaced the
  provider, and the run used K. Now the run uses the stored credential of X, which
  can be a different account, and the URL of X. A warning says that the key is
  ignored, also for `MINIMAL_AGENT_API_KEY` and `apiKey` in the config file. The CLI also ignores `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` in this
  form, with a warning. With no stored credential, the start fails. It also
  fails for a model that does not use Chat Completions or is not in the catalog
  of X. **To use K as before, remove `--provider X`.** Set
  `--proxy-speedup-upstream` if the proxy default is not the correct upstream.
- 2026-12-24: **Upgrade the delta proxy first, then the CLI. For a rollback, do
  the CLI first, then the proxy.** The previous CLI (`63b4f1c`) with the new
  proxy had no regression in the tested cases. This CLI with proxy 0.2.3 or older works with
  `--provider` only if the provider needs just `Authorization: Bearer`, because
  that proxy does not forward the other headers. Other providers fail:
  `opencode-go` with 400 `MissingSessionID`, and a provider that needs
  `x-api-key` or `api-key` with 401. With the old proxy, a billing error inside a
  stream is also sent again and again, and each request can cost money.

### Fixed

- 2026-12-25: **Print mode shows when a quota wait ends (todo 029).** The line now
  has the date, the time and the time left, the same text as the terminal UI:
  `waiting for quota reset at Fri 25 Dec 11:30 (5d 12h)`. Before, it did not say
  if the wait was one minute or five days. A wait with no known reset time prints
  the line as before. A reset time that is not a valid date now shows
  `an unknown time`, also in the terminal UI, and not `NaN`.
- 2026-12-25: **A compile on a Mac with no WindowServer now names the cause.**
  Before, the self-test of the computer-use helper hung for 60 s and the build
  gave only a timeout. Now it stops at once. A dev build tells you to set
  `MA_COMPILE_NO_HELPER=1`. A release still fails, because it must embed a
  tested helper.
- 2026-12-24: **A restored draft no longer doubles after a failed turn.** When
  a request failed and you resumed the session, the input could hold the same
  text two times, and two times more after each new failure. The next prompt
  now replaces the restored draft in the session file, through the new session
  record `user_rollback`. If you exit and send nothing, the draft stays. Text
  that doubled before this fix stays in the draft: delete it one time. Version
  0.1.2 opens a session with the new record, but ignores the record.

## [0.1.2] - 2026-12-24

### Security

- 2026-12-23: **Project plugins need your approval before they load.** Before,
  the code in `<cwd>/.agents/minimal-agent/plugins` ran at startup with no
  question, so a cloned repo could run code. Now a session on a terminal shows
  the folder and the plugin ids and asks (default no). A change in a file asks
  again. A run that cannot ask (`-p`, ACP, a sub-agent, a command) skips
  plugins with no approval and writes one line to stderr. New flag
  `--trust-project-plugins` loads them for one run in this project. The env
  value `MINIMAL_AGENT_TRUST_PROJECT_PLUGINS=1` does so in every project. **If you use
  project plugins in scripts, approve them one time in a terminal or add the
  flag.**
- 2026-12-23: **Bun does not run project code before the CLI starts from
  source.** `ma` and the shebangs of `src/index.ts` and `src/main.ts` start
  Bun with
  `--config=/dev/null --no-env-file --no-install --tsconfig-override=/dev/null`.
  Before, an untrusted project ran its code with no trust prompt: the `paths`
  of a `tsconfig.json` or `jsconfig.json` (also in a parent folder) replaced
  the entry script, and a `bunfig.toml` preload ran. Its `.env` set env
  variables. A plugin from source cannot use the `paths` of its own
  `tsconfig.json`. The CLI from source thus no longer gets
  variables from a project `.env`: export them in the shell. `bun
  <path>/src/index.ts` without the flags still has the problem, see "Start it
  in a project folder" in the README. Bun also does not install a missing
  package for a source plugin: run `bun install` in the plugin. The compiled
  binary does not change. This does not make an untrusted folder safe: the
  tools and commands of a session still run in that folder.
- 2026-12-23: **Live-area scripts of plugins start in a neutral folder.**
  Before, a live-area slot command started in the folder of its plugin, so Bun
  could read the `tsconfig.json`, `bunfig.toml` or `.env` of the project. The
  script now gets the project folder in `MINIMAL_AGENT_CWD` and its plugin
  folder in `TUI_PLUGIN_DIR`. A script that used its start folder must read
  these values.

### Added

- 2026-12-23: **Cache summary rows at milestones, not one row for each
  miss** (todo 009). A session gets a row at its miss 1, 3, 10, 30 and so on.
  The REPL subscribes to the `cache.didSummary` bus event with
  `attachCacheSummaryRows` (`src/ui/status/cache-summary-row.ts`) instead of
  one `cache.didBreak` row for each break. The row is loud (`◆`, solid) only
  for a loud summary (a fixable miss with a real cost), else a quiet dim row
  (`◇`). A summary of another session is labeled with its first 8 characters,
  as the break row. The break row file stays for hosts that show each break.
- 2026-12-23: **A notice shows when the model rejects media input.** Core
  replaces the images, documents, audio and video in the history with a short
  text and sends the turn again once. The CLI shows one warning line with the
  model and the number of replaced blocks. The session log keeps the media, so
  a resume can pay one more rejected request.

### Changed

- 2026-12-23: **Resume and fork keep the thinking-history state of the
  session.** `--resume`, `--resume-same-sid` and an ACP resume restore it. So
  a session that fell back from `--thinking-history keep` to `strip` does not
  start with `keep` again. The default stays `strip`. `keep` now works only on
  the models that the Anthropic plugin marks for it.
- 2026-12-23: **The CLI stops plugins and their child processes cleanly on
  exit.** It runs the cleanup of each plugin, sends SIGTERM to the child
  processes that it tracks, and sends SIGKILL to those that still run after
  1.5 s. This covers the end of a REPL, a `-p` run, a failed run, a host mode,
  SIGTERM and SIGHUP. A signal exit waits at most 3.25 s for this cleanup.
- 2026-12-24: Pin core to `d3b16819` (0.1.1 had `c92119d5`). With this core:
  - An unknown provider error code stops after 3 retries.
  - A complete reply is not requested again when the provider keeps the
    connection open or resets it.
  - The final turn of a wrap-up is not sent again after a timeout cut.
  - The system prompt has at most 2 cache markers, so the message anchor
    fits in the limit of 4.
  - An image in a failed tool result no longer makes the Anthropic API reject
    the request.
  - Config hooks can run on plugin events (`event.NAME` keys in `hooks.json`).
  - A Claude 5.6 reply that stops with `schema_enforcement_failed` is discarded
    and tried again, at most 2 times.

### Fixed

- 2026-12-23: **Raw markdown fragments stayed in scrollback after the terminal
  became narrower.** mdstream keeps the width from its start, so its live
  previews wrapped and each redraw left a fragment. The CLI now cuts each
  preview to the live width. Known limit: a preview that is on screen during
  the resize can still leave one fragment.

## [0.1.1] and earlier

### Changed

- Pin core to `9bde081` to restore child process launches after a Bun upgrade.

- 2026-12-06 `a6db8c1`: **One wall-aligned frame clock for all live
  clocks** (`src/ui/frame-clock.ts`, `src/editor/live-batch.ts`). Live
  clocks skipped or repeated a second, because each slot re-armed its timer
  after its handler settled and each clock had its own phase. Now one timer
  on a wall-aligned grid drives all live content. Slot handlers start at
  T-400 ms with `ctx.nowMs = T`, and all results and the tool tree commit at
  T+5 ms in one paint. A `refreshOn` event paints at once and does not move
  the grid. A wall-clock step back of more than 1 s re-bases the grid, so
  clocks never freeze. Paints drop from about 7 to 1 per second for all 1 Hz
  content. A 10-minute seeded soak and the adversarial cases (wall jumps,
  event storms, slow and hung handlers) are tests.
- 2026-12-06 `a6db8c1`: **The tool tree has no truecolor fade.** Its dot is
  the 1 Hz `●`/`○` blink, the same as the Jobs and fleet widgets.
- 2026-12-06 `bea94ce`: core pin moved to `532a2d5` (live-area `nowMs`).

### Added

`--subagent-unclamped-tools` lets specialists use role tools outside the
lead's `--tools` list. The default is off. `--no-subagent-unclamped-tools`
overrides `MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS` or `subagentUnclampedTools`
in config.

- A compiled darwin binary embeds the computer-use helper of
  `ma-computer-use-plugin` (`scripts/computer-use-helper.ts`). `compile.ts`
  builds it with `xcrun swiftc` from `native/Sources` into
  `tmp/cu-helper/<target id>/`, checks it with `codesign --verify --strict`,
  runs `--selftest` when the host can run the arch, and adds it as the
  package file `native/build/ComputerUseHelper`. So the darwin targets of
  `compile:release` and `compile:release:all` need a Mac with Xcode or the
  Command Line Tools. The Linux targets need nothing new. A release stops
  when it cannot build the helper. A dev build warns and embeds no helper.
- `MA_COMPILE_NO_HELPER=1` skips the helper in a dev build, with a log line.
  A release ignores it and still needs the helper.
- The helper result has a selftest status, `passed` or `skipped: <reason>`.
  The compile log line shows it, and the build info (`MA_BUILD_INFO`) of a
  binary with a helper gets it as `helperSelftest`. A build with no helper
  has no new field.
- `sessions dump` shows sideband refs in user text through the display
  handlers (`loadSidebandOnly` with `display`). A paste ref becomes its chip
  label and, when the file is there, the file text in a fenced block. The
  XML form is `<display kind label [missing] [truncated]>`. A block with a
  `sideband` mark (not `undefined` and not `null`) keeps its raw text, the
  same rule as the SessionHistory dump. `session-dump-paste.ts` is removed.
  The dump target comes from the index of the same `sessionsDir`.

### Changed

- `--debug` in protocol mode (`--json`) no longer mirrors diagnostics to
  stderr. Print mode still does. Set `MINIMAL_AGENT_LOG_STDERR=1` to mirror
  them in any mode.
- The `transport.request-dump` log rows are plain text now: a
  `request <model> · <facts>` header, no `╭ │ ╰` frame, no close row, no
  rows for empty source lines (a line of only spaces or tabs stays), and an
  elided row reads `<n> lines hidden` (`1 line hidden`). Under `--verbose` a
  part row holds only its label and size, so the text is not written twice.
  Every row carries `req`, a short id that is the same on all rows of one
  request. This withdraws the 2026-11-19 promise that the plain rows keep the
  same text.
- The XML dump removes each char that XML 1.0 does not allow (`xmlSafe` in
  `escapeXml`): C0 controls other than TAB, LF and CR, U+FFFE, U+FFFF and a
  lone surrogate. This is on all XML output (tool results, assistant text,
  user text). Before, these chars went into the XML as they were. The
  SessionHistory dump does the same, so the two XML texts stay equal.

- `--debug --verbose` request dump: each annotation at the end of a
  `tool_result` (output preview, raw output footer, active-mode stamp,
  diagnostics, and plugin kinds) gets its own reference line before its
  first line, for example `↳ annotation · <ma::agent::output-preview> ·
  shown 10 · total 14 · tool Bash`. The data comes from the persisted
  outcome of the block (`block.outcome`, checked by `viewPersistedOutcome`).
  With no valid record, the sideband codec reads the tags at the end of the
  text, and the line ends with `from text`. An annotation that the line cap
  hid gets its line at the end of the block, marked `not shown`. New
  `DumpBlockRef.annotations` (`DumpAnnotation`), `DumpViewOptions.sideband`,
  and the `msg-annotation` origin ref.
- Plugin bus: `editor.submitted` is emitted for each typed editor line, and a
  `prompt.inject` prompt now has `prompt.submitted` `source` "inject".
- `--debug` request dump: each part shows a faint size label (`1.2 kB · ~310
  tok`): UTF-8 bytes of the wire text and approximate tokens from
  `@minimal-agent/core/host/token-estimate`. It applies to header and body
  rows, tools, system blocks, messages and (verbose) message content blocks.
  Each section header shows its total, and the frame header facts show the
  request total. The plain-text log and stderr rows get the same labels
  without color. `dumpView` computes the sizes once per view.

### Fixed

- 2026-12-19: **An ambiguous session id prefix gets its own error**
  (`src/commands/session-prefix-text.ts`, `src/main.ts`,
  `src/startup/entry-args.ts`, `src/commands/dump.ts`). `--resume <prefix>`
  printed `no saved sessions found to --resume last` when more than one
  saved session started with the prefix, for example a session and its
  `-backup-01` copy. `--resume-same-sid` and `--dump` printed the same kind
  of wrong text. The three commands now print the prefix, the number of
  sessions that match and their full ids, with `(backup)` after a backup.
  The exit code does not change.
- 2026-12-12: **Queue decoration block aligns at column 0**
  (`src/ui/chrome/queue-decoration.ts`,
  `src/ui/chrome/queue-decoration.test.ts`). Removed the 2-space left margin
  from the header, item rows, selected row, overflow tail, navigation elision
  rows, and hint row so the queue block aligns vertically with the prompt,
  status row, and footer widgets.
- 2026-12-08: **The shell layout timing test failed most umbrella CI runs**
  (`src/cli/shell-layout/corpus.test.ts`). It timed one layout of a 128 KB
  input against 50 ms. A laptop takes 20 to 30 ms, but a busy CI runner took
  up to 169 ms. With all CPU cores busy, 7 of 10 local runs failed. Now the
  test takes the best of 5 runs against 200 ms. The same load gives 0 of 10
  failures, and a quadratic layout (626 ms) still fails the test.
- Computer-use helper build (`compile.ts`, `computer-use-helper.ts`,
  `gen-embedded-plugins.ts`):
  1. The helper dir `tmp/cu-helper/<target id>/` goes into the compile
     cleanup before the build. Before, a failed swiftc, codesign or
     selftest, or a Ctrl-C during swiftc, left the dir behind.
  2. The toolchain check needs a swiftc file under the developer dir
     (`DEVELOPER_DIR` or `xcode-select -p`):
     `Toolchains/XcodeDefault.xctoolchain/usr/bin/swiftc` (Xcode) or
     `usr/bin/swiftc` (Command Line Tools). A stale setting that names a
     deleted Xcode is now "no toolchain", and the build never runs `xcrun`
     for it.
  3. A helper step that cannot start (`Bun.spawn` throws ENOENT) now fails
     as `compile: computer-use helper for <id>: <step> failed (exit 127)`,
     not as a raw stack trace.
  4. `addExtraFiles` fails when the package `files` already has the key with
     another path. Before, the extra file replaced it with no error.
- The session title call now uses the credential of the session (core fix:
  side calls read the loader `targetSource`). Before, with 2 stored
  credentials of one provider and `--credential-name` set to the second
  one, the title call sent the store default and the API could refuse it.
  New e2e test `src/e2e/title-credential.e2e.test.ts`: the real CLI in a
  PTY REPL, a fixture provider
  (`src/e2e/fixtures/ma-llm-title-cred-fixture-plugin`) that accepts only
  the pinned fake key, and the real title plugin. It checks the key of the
  title request and the `kind:"title"` line in `index-meta.jsonl`.
- `prompt.inject` now sends `prompt.submitted` with `source: "inject"` (was
  `"user"`). Intercom, background-job, sub-agent, cron and cloud wakes then do
  not look like typed text, so the title plugin makes no title from them. A
  typed line still sends `"user"`. An injected `/cmd` line still goes to the
  command path, and a blank inject still makes no prompt. The plugin
  `source` text (for example `cron:abc`) does not go into `PromptSource`.
- `--debug --verbose`: the tool params table cut the description with `…`,
  and a long enum type left only some cells for it. Now nothing is cut: the
  description word-wraps in its column, a long type wraps at `|` in a column
  capped at about 30% of the room, and a narrow room (description column
  below 20 cells) uses a stacked form (`name type required`, then the
  indented description).
- `--debug --verbose`: wrapped rows broke in the middle of words. Description
  lines, elided hints, header/body values and `┆` JSON rows now word-wrap at
  spaces (`hardWrap` has a new `word` mode). Only a word wider than the line
  is cut. Compact mode and the plain-text log do not change.
- `--debug --verbose`: a long header value or a pretty-JSON body line (`┆`
  rows) did not wrap and passed the terminal width. They now hard-wrap to
  the room after the real prefix width. Part and section title lines clip
  to the wrap width.

### Changed

- `--debug` request dump: the token count is provider-owned (core change
  `2026-11-20-provider-owned-token-estimate`). `dumpView` calls
  `lookupTokenEstimator(req.model, req.providerId)` one time for each view.
  When the (provider, model) pair has no estimator, each part, each section
  total and the header total show bytes only (`1.2 kB`, no `~N tok`). The
  host never uses a fallback ratio. The label format and the dim style do
  not change. A new golden (`synthetic.compact-w80-no-estimator.ansi`) holds
  the bytes-only form. The tests register an explicit test estimator
  (`makeCharRatioEstimator(3.5)`) for the token form.
- `--debug` request dump: the `--- POST <model> ---` header is gone. Each
  request is now a tool transcript frame, made by the shared frame helpers:
  `  ╭ ◆ request  <model> · stream · 12 tools · 34 msgs · 14:43:26`, the body
  behind the `│` gutter, and the `╰` closer. The header uses the tool header
  paint and icon; the facts sit at the place of the tool `· time`. On a
  narrow width the facts go first, then the row clamp clips the model with
  the `...(+Nch)` hint. Plain-text rows (log, stderr) use the same helpers
  with the color removed; row 0 stays the header, and verbatim source lines
  keep their exact text. The view now carries the event time (`ts`).
### Removed

- 2026-11-21: **BREAKING: remove the tool-output-conventions system-prompt part.**
  Removed: the tool-output-conventions system-prompt part, its slot, the
  `--system-tool-output-conventions` / `-file` / `--no-` flags, the env vars
  and the config keys. Breaking: old flags now fail as unknown flags; the
  system prompt bytes change (one prompt cache miss).
  - The startup systemHash changes. The first resume of an old session shows
    the drift warning one time. After that, the hash does not depend on the
    blob-store setting.
  - The env vars `MINIMAL_AGENT_SYSTEM_TOOL_OUTPUT_CONVENTIONS(_FILE)` and
    the config keys `systemPrompt.toolOutputConventions(File)` are removed.
  - The README table row, the help rows and the sub-agent inheritance entry
    are removed. The raw-output footer and the output-preview annotation
    stay.

- 2026-11-20: **Breaking: the loop-safety flags and the reflection cooldown
  are removed.** Core removed the reflection checkpoint and the `loopSafety`
  system prompt slot. A plugin (disabled by default) will add the feature
  again later.
  - The flags `--system-loop-safety`, `--system-loop-safety-file` and
    `--no-system-loop-safety` are removed. The CLI now rejects them as
    unknown flags. The env vars `MINIMAL_AGENT_SYSTEM_LOOP_SAFETY(_FILE)` and
    the config keys `systemPrompt.loopSafety(File)` have no effect.
  - The CLI no longer shows a cooldown row at a checkpoint, and no longer
    shows the `reflection ack` notice. `src/reflection-cooldown.ts` is
    removed.

### Changed

- 2026-11-20: **`--debug` dump shows the HTTP headers and the other body
  fields.** New `headers` and `body` sections before `tools` (from core's
  `RequestSnapshot.headers` / `.body`, secrets masked by core). Default:
  aligned `key value` rows, one-line values cut with the `...(+Nch)` hint,
  header names lowercase and sorted. `--verbose`: full values, and an
  object value as pretty JSON behind the `┆` gutter. REPL: key cyan, value
  normal, masked value dim italic. New `src/logging/request-dump-kv.ts`;
  `DumpView.kv`; row data kind `field` with `key`. Goldens updated.
- 2026-11-20: **`--debug` dump shows the tool parameter schemas.** New helper
  `src/logging/tool-schema.ts` turns `input_schema` into typed rows (type
  arrays, enums, `T[]`, `anyOf`/`oneOf`, nested objects, required marker,
  default). Default mode adds a one-line `params:` summary under each tool.
  `--verbose` adds an aligned parameter table. Log rows, stderr rows and the
  REPL block all show it. Goldens updated.
- 2026-11-20: **Live tool tree: every running tool call shows in the live
  area.** Replaces the one group row `Running N tools · Fetch ×7 · (12s)`.
  Terms: `GLOSSARY.md` (tool call, batch, wave, concurrency cap).
  - Header: `● Running N tools · K queued · 12s`. `· K queued` shows only when
    K > 0. The time counts from the oldest call that still runs.
  - Rows: `├ ● ⤓ Fetch  npr.org/sections/news`, in call order, the last with
    `╰`. Icon and color come from `src/plugins-ui/tool-presentation.ts`.
    Targets are short: no `https://`, no `www.`, no trailing `/`, paths
    relative to the cwd, `"pattern" in path` for `Grep`, long text cut in the
    middle with `…`. A row shows its own time (`12s`, `1m04s`) only when it
    differs from the header time by 2 s or more.
  - Blink: `●` and `○` change every second (a 2 s cycle). Each row takes the
    opposite phase of the row above it when it starts, and keeps it until
    its call ends. In truecolor the `●` fades from the tool color to dim in
    5 steps; in 16 colors only the glyph changes. The terminal blink code is
    not used.
  - Limit: at most 10 rows, and fewer when the header and rows would take
    more than half the terminal height. The other calls go side by side on
    the last row in short form, in at most 2 lines, cut with `…`.
  - Queued calls (the concurrency cap is full) show as a dim `◌` on that
    side-by-side row, and move up into the list when they start. The CLI
    reads them from the `item_started` events of a round.
  - One call: `● Running ⤓ Fetch  npr.org/sections/news · 3s`, with no tree.
  - A modal pauses the tree: `○ Paused · N tools · 12s`, dim `○`, no blink.
  - The row of a call goes away in the same frame as its block reaches the
    scrollback (`EditorController.beginFrame` / `endFrame`).
  - The stray `·` before the first timer tick is gone.
  - Known limit: in a terminal that draws East Asian Ambiguous characters
    wide, the tool tree rows can shift.
  - Code: `src/ui/status/tool-calls.ts` (`ToolCallTracker`, the one source of
    truth for the open calls), `src/ui/status/tool-tree.ts` (pure rendering),
    `LiveAreaStatusController` option `toolTree`. `EditorController.setStatus`
    takes a string or a list of rows. `createStatusPort` no longer groups
    calls, no longer takes `{ now }`, and `toolGroupLabel`,
    `TOOL_GROUP_NOTIFICATION_ID`, `TOOL_PINNED_CATEGORY` and
    `pinnedEntryStart` are removed. The test `tool-group-status.test.ts`
    that pinned the old group row is replaced by `tool-tree.test.ts`.

- 2026-11-20: **The cache-break row has the warning color for every break.**
  Before, an expected break (for example `ttl expired`) had a sky `◇` and
  `cache` label, which looked cyan, and only an actionable break was gold.
  Now both kinds use the warning color (gold, as the `⚠ warn` block of the
  scrollback sink). The glyph still tells them apart: `◇` with a dim body
  is expected, `◆` with a normal body is actionable
  (`src/ui/status/cache-break-row.ts`).
- 2026-11-20: **e2e: a headless run waits for its background job.** New
  `src/e2e/headless-bg-wait.e2e.test.ts` with a scripted fixture provider
  (`src/e2e/fixtures/ma-llm-bg-wait-fixture-plugin`). The real CLI (`-p`,
  `stream-json`) starts `BackgroundRun`, answers "I wait.", and the
  ma-background `turn.willStop` hook holds the turn until the job ends. The
  result has the job output, the exit code is 0 and the job exited 0. A
  negative control (`MINIMAL_AGENT_BG_HEADLESS_WAIT=0`) gives only the
  rounds run/wait and no job output. A worker run that gets SIGTERM while
  the hook waits exits 143 in less than 1.5 s with no "a live handle kept
  the process" line, and the job is stopped. A plain `-p` run (no SIGTERM
  owner) that gets SIGTERM while the hook waits ends by the signal, and the
  job is stopped. The child env drops the worker, `MINIMAL_AGENT_BG_*` and
  parent session keys. Test only. It skips with a warning when the sibling
  ma-background plugin is absent, and fails when `CI` is set.
- 2026-11-20: **Concurrent tool calls: waves, one status row, default cap
  10.** Requires core `baf21e72` (branch `concurrent-tool-calls`). Terms:
  `GLOSSARY.md` (wave, concurrency-safe, concurrency cap).
  - Transcript: a call in a wave (core sets `started.concurrent`) keeps its
    rows and writes them as one block when the call ends, so the blocks
    come in end order. The block header shows the start time of the call.
    A solo call and a `Bash` call do not change: their rows show live.
  - Status row (decision A): while 2 or more calls run, the status row
    shows one line, for example `Running N tools · Fetch ×7 · (12s)`, with
    the timer of the oldest call that still runs and the tool names in the
    order they first started. With one call, the row is the same as
    before. A modal still pauses the timer. The decoration band does not
    change. The group row has the new notification id `tool.group`
    (`TOOL_GROUP_NOTIFICATION_ID`); a single call keeps `tool.running`.
  - `createStatusPort(bus, opts?)` takes an optional `{ now }` clock for
    the start time of each call (default `Date.now`).
  - Concurrency cap: the CLI resolves it once at startup with core's
    resolver: env `MINIMAL_AGENT_MAX_CONCURRENT_TOOL_CALLS` > config.jsonc
    `maxConcurrentToolCalls` > the CLI default 10
    (`CLI_DEFAULT_MAX_CONCURRENT_TOOL_CALLS`,
    `src/config/concurrency-cap.ts`). It gives the value to the
    interactive, event-stream and ACP host routes. The SDK default in core
    stays 1; the CLI default is 10. Sub-agent workers are CLI processes,
    so each worker resolves its own cap. To get the old serial loop, set
    the env or the config value to 1.
- 2026-11-20: **SIGTERM wrap-up for a headless sub-agent worker.** A `-p`
  run with `--output-format json`, `stream-json` or `open-responses` and a
  non-empty `MINIMAL_AGENT_WRAP_UP_TOOLS` (the sub-agents plugin sets it for
  each worker) now answers the first SIGTERM with ONE short final turn that
  advertises only those tools, then exits 143 (`run_finished` `truncated`,
  then the `result` line). A second SIGTERM (500 ms or more later), or 45 s
  after the first one, ends the process at once with 143. After the run, a
  live handle can keep the process at most 2 s more. A SIGTERM after a
  completed run does not change its exit code. Without the env (a normal
  user or CI run), SIGTERM works as before (`src/startup/headless-wrap-up.ts`).

- 2026-11-19: **`ma sessions` shows the saved session title.** A title
  that a user or the title plugin saved in `index-meta.jsonl` replaces the
  first prompt in the list and in the detail header (order: user, ai,
  derived, then the first prompt). A dim `✦` marks an AI title. The detail
  view also shows the first prompt and a `title: <source> · <model> · <in>
  in / <out> out · $<cost> (not in session cost)` line. `--json` rows (and
  children) get `title` (the shown title), `titleSource` (only for a saved
  title) and `prompt` (the first prompt); `version` stays 1. The query also
  matches the saved title. Plugins get a run-mode fact (`ctx.run`: `repl`,
  `one-shot`, `stream-json`, `host`, `subagent`, with `interactive`,
  `providerId`, `dryRun`; `src/startup/run-mode.ts`) and a shutdown signal
  for side calls (`src/startup/shutdown-signal.ts`). Each
  `prompt.submitted` event has `source`: `user` (typed), `command`,
  `expand`, `recovery` or `continue`.

- 2026-11-19: **`ma sessions --backfill-lineage [--dry-run]`.** Links old
  sub-agent sessions (saved before the index had a lead id) to their lead,
  from the lead transcript or the attach parent pid, and prints the counts
  (candidates, linked by transcript, linked by ppid, ambiguous, unknown).
  `--dry-run` writes nothing. Inferred children show like recorded ones;
  `--json` rows have `lineageSource` (`recorded`, `transcript`, `ppid`) and
  `forkOf`. A forked or resumed session shows a dim `↻` before its prompt in
  the list, and `resumed from <sid8>` in the detail header.

- 2026-11-19: **The `--debug` request dump renders core's typed
  `llm.requestWillSend` event.** Core no longer formats the dump and no longer
  reads `DEBUG` / `VERBOSE` for it; it publishes a redacted request snapshot on
  `@minimal-agent/core/host/request-inspector`, and builds it only when a host
  subscribes (zero cost without `--debug`). The CLI subscribes only with
  `--debug`. The REPL block (`src/ui/status/debug-dump*.ts`) renders from a
  typed view (`src/logging/request-dump-model.ts`) instead of parsing text
  rows; its output is byte-identical (goldens in
  `src/ui/status/__golden__/debug-dump/`). The plain rows
  (`src/logging/request-dump-text.ts`) still go to the session log file and,
  in print and protocol mode, to the stderr mirror, with the same text and
  `row` / `last` / `kind` data, through the session diagnostics of the
  request. `--verbose` still shows full text with line gutters. A request
  with an explicit empty `tools` or `system` list no longer prints a
  `[0 tool(s)]` / `[0 block(s)]` section. The gate is `--debug` or
  `DEBUG=1`, one rule for the log rows and the REPL block
  (`src/cli/debug-gate.ts`). `DEBUG` must be `1`; other values no longer
  enable the request dump (the old core gate took any non-empty `DEBUG`).

- 2026-11-18: **The prompt-cache anchor marker is on by default.** With the
  new core default, every run (`-p` and the REPL) sends the anchor marker on
  the message before the latest assistant turn. Turn it off with
  `--no-cache-anchor`, `MINIMAL_AGENT_CACHE_ANCHOR=0` or the config key
  `"cacheAnchor": false`. A sub-agent inherits an explicit off from the lead
  through the startup profile. `--thinking-history` is unchanged and stays
  `strip` by default.

### Added

- 2026-11-20: **Generic host countdown for plugins**
  (`src/host-countdown.ts`). The CLI gives the plugin loader its own
  `countdown` (`PluginLoaderOptions.countdown`). When a hook handler calls
  `ctx.countdown({ id, label, ms, signal })`, the live area shows
  `⏸ <label> · Ns remaining · press Esc to skip`. Esc ends the wait with
  `"skipped"` and the turn continues. An abort of `signal` gives
  `"aborted"`. The end of the time gives `"elapsed"`.

- 2026-11-19: **New `sessions` list and detail view**
  (`src/commands/sessions.ts`, `src/commands/sessions-detail.ts`,
  `src/ui/chrome/sessions-command.ts`, `src/ui/chrome/sessions-detail.ts`).
  The list reads the core session catalog: the newest 30 lead sessions,
  newest last, grouped by day, with start, duration, first prompt, tokens,
  cost, model and a status glyph. Sub-agent sessions show under their lead
  as a tree (`├` / `╰`, depth 1 and 2; deeper levels collapse into
  `… +N deeper · sessions <sid8>`). Empty sub-agent sessions are hidden in
  the list and in the detail view unless `--all`. The footer gives the shown
  and total counts (`about M` / `≥K hidden` when the catalog cannot know
  without a file read), and `no sessions · N hidden · --all` when all rows
  are hidden.
  - New flags: `--limit <n>` (default 30), `--page <n>`, `--all`,
    `--since <age|date>`, `--cwd <dir>`, `--subagents none|tree|flat`. The
    global `--model <text>` and `--json` apply too.
  - `sessions <sid>` (4+ hex characters, dashes allowed) opens the detail
    view: the header, the full sub-agent tree at all depths and a timeline.
    A prefix that starts more than one sid lists the matches and exits 1. A
    full sid wins over longer sids. `sessions last` opens the newest session
    with the same rule as `sessions resume last` (current directory first).
    The detail view may append lazy summary lines to the index, as the
    catalog does for the list.
  - `--json` is version 1: list `{version, order: "newest-last", total,
    hiddenCount, unknownCount, page, limit, rows}` with the raw catalog rows
    (full model ids, recursive `children`); detail
    `{version, kind: "session", row}`; ambiguous prefix
    `{version, kind: "ambiguous", prefix, sids}`.
  - Breaking: the positional query no longer is a fuzzy filter on the date.
    It is a case-insensitive substring of the session id, cwd or model, and
    of the title only when the title is known (the index has a saved summary
    line for the session; the list and the detail view save one when they
    compute the summary). On an old store most sessions have no summary line
    yet, so a title word often gives no hit. Use `--since` for dates. A hex token of 4+ characters that starts a
    sid is a sid, not a query (for example `sessions 2026-05` can match a sid
    prefix).

- 2026-11-18: **The TUI writes one scrollback row for each prompt-cache
  break** (`src/ui/status/cache-break-row.ts`). The row comes from the
  `cache.didBreak` plugin bus event, not from the diagnostic severity, so an
  expected cache expiry is shown too. Before, the scrollback sink dropped
  info, and a 63 min idle turn that rewrote 26,426 tokens showed nothing.
  For example:
  `◇ cache rewrote 26,426 tok · ttl expired · idle 63 min > 5 min TTL · turn 5 · 16:49:36`.
  A break that someone can act on is gold (`◆`); an expected one is dim
  (`◇`). The row names the changed part, the request id of a likely server
  miss, the run of breaks, and the session of a break that is not this
  session (an in-process sub-agent). It goes through the compositor's
  `writeBlock` and is never wider than the terminal. `ReplCompositor`
  declares the optional `writeBlock`.

- 2026-11-18: **New flags `--cache-anchor` and `--thinking-history
  strip|keep`, also for the REPL** (`d01f4ce`, Matthew). They set the
  prompt-cache fix of core (`00b1ac1`): a second rolling cache marker and
  append-only thinking for models that keep it. Both are OFF by default, so
  requests are unchanged. A live A/B on Haiku 5.5 found keep + anchor at 40 to
  44 percent of the cost, with 0 cache misses.
- 2026-11-18: **A sanitizer for untrusted text that a plugin writes to the
  scrollback** (`ac6b555`, `src/ui/sanitize-scrollback.ts`, Frank). It has no
  caller yet.

- 2026-11-18: the live tool preview and the session replay cut the body of a
  tool result with the stored `outcome` of the result (`bodyEnd`, or the core
  `viewPersistedOutcome`), not only with the annotation regex
  (`src/ui/tool-transcript/format.ts`, `tool-view.ts`, `src/session-replay.ts`,
  `src/session-replay-derivers.ts`). The regex stays as the fallback for a
  result with no or a bad `outcome`. The terminal text is the same for the same
  content. One intended fix, display only: a body that itself holds the text
  `\n\n[note:` (for example a log line) is no longer cut at that text. Model
  bytes do not change.
- 2026-11-17: the notice of a target switch names each value that changed
  (`src/startup/turn-notice-text.ts`, `src/ui/turn-notice.ts`), in the order
  credential, provider, model, effort: `[target] Changed credential to
  "second" (was "full")`. Before, it named only the model, so a
  credential-only switch said `Adopted model "m" (was "m")`. This is the text
  of print mode, of host mode and of a sub-agent that follows its lead; the
  `/provider`, `/model` and `/effort` commands of the TUI print their own
  lines, as before. An automatic model adoption keeps its text.
- 2026-11-17: `--resume` starts on the target that the session last used
  (`src/startup/resume-target.ts`). After a `/provider`, `/model` or
  `/effort` in a session, a resume of it uses the provider, credential and
  model of the newest `target_switch` record. Precedence: the `--provider`,
  `--model` and `--credential-name` flags, then the record, then the env,
  then the config. With one of those flags the record is not used. A record
  is checked first: the provider must be installed, the model must be one of
  its models, a named credential must be stored, and the effort of the run
  must be a level of the model. A record of the generic endpoint is used
  only when this run configures an endpoint and a format (flag, env or
  config): the record never gives them. A check that throws (an auth store
  that cannot be read) counts as a record that cannot be used. If not, the
  session starts on the usual target with one notice. The effort of the
  record is not restored.
- 2026-11-17: A RUNNING sub-agent follows a target switch of its lead, in
  place (`src/startup/target-control-worker.ts`). A worker reads its control
  file path and key from its env at boot and removes them, so its own tools
  never see the key. It polls the file each second, checks each line (mac,
  lead session id, sequence number), and applies the follow rule: it
  follows only when it uses the lead's old credential and provider, keeps
  its own model when the new provider has it, and keeps its own effort when
  the model has it. It resolves the auth from the store and switches its
  own core. A line that fails a check gives one diagnostic and changes
  nothing. The worker removes the file when it ends. Its own sub-agents
  follow the same way. Any tool can put a file at the control path, so the
  open does not block and does not follow a symlink, and only a regular
  file of this user is read: a FIFO, a symlink or a directory there is
  ignored with one diagnostic and cannot stop the worker.
- 2026-11-17: Switch the credential, provider, model or effort at any time
  in the TUI, also during a turn or a quota wait, with no restart.
  - `/provider [credential] [model]` (alias `/credential-name`): the
    credential gives the provider. The model stays when the new provider
    has it. If not, the command asks for a model and changes nothing.
  - `/model [model-id]`: a model of the live provider.
  - `/effort [level|default]`: a level of the live model.
  - With no argument, each command lists the valid values. A value on the
    right that is not valid any more resets, and the command says so.
  - The core ends the wait, builds the system prompt again, and discards
    the old thinking. The prompt cache starts again after a switch.
  - `src/startup/live-target.ts` follows each change for the TUI and for
    host mode (ACP): it writes `MINIMAL_AGENT_MODEL`,
    `MINIMAL_AGENT_PROVIDER`, `MINIMAL_AGENT_CREDENTIAL_NAME` and
    `MINIMAL_AGENT_EFFORT`, sets `ctx.queryTarget`, and emits the plugin
    bus event `target.didSwitch` with `{from, to}`.
  - The ModelInfo tool and new sub-agents now get the live provider. Before,
    they kept the boot provider after a switch.
  - The TUI session gives the core the stored credential names, so an
    unknown credential name is refused.
- 2026-11-12: A compiled binary carries every first-party plugin.
  `scripts/gen-embedded-plugins.ts` writes a table of literal `import()`
  thunks plus text and file imports for each plugin dir with a
  `manifest.json` or `provider.json`. `scripts/compile.ts` maps
  `#embedded-plugins` to it (from source, `package.json#imports` names an
  empty stub), and `src/index.ts` registers it with core. User and
  project copies still win by id. A release embeds a `git archive` of the
  plugins HEAD (or `MA_PLUGINS_SHA`), not the working tree. The hidden
  `<binary> __run <plugin-id>/<script> [args]` runs an embedded entry
  script (manifest `scripts`): a path or an unknown id exits 64.
  `compile-e2e.sh` checks the plugin and provider counts from an empty
  HOME, the user shadow, `__run`, and a BackgroundRun job plus a
  SpawnAgent child against a mock model with no bun on PATH. Removed:
  `scripts/bundle-plugins.ts`, `plugins.bundle.json`, the
  `<cli>/plugins` root and `compiledPluginsRoot`.
- 2026-11-04: Root help reads the core plugin catalog (manifest JSON only,
  no plugin module import). A new HOST MODES section lists usable host
  modes with their plugin id. PLUGIN NOTES keeps the static block first,
  then the plugin `cli.helpSections`, by plugin id, then declared order.
  `--help --all` also shows disabled host modes and off plugins with the
  reason (`cli`, `env`, `config`, `manifest`, `platform`, `invalid`,
  `permission`, `collision`). `--all` keeps its meaning outside help
  (`auth-status plan --all`). `--host-mode <id> --help` prints help for
  that host mode (description, plugin id, args, examples). An unknown id
  exits 2 with the help error format. JSON help has the new sections.
- 2026-11-04: `--help --json` and `--help --output-format json` print the
  help model as JSON (with `contractVersion`) for root help and for every
  command help form (`<cmd> --help --json`, `help <cmd> --json`). No color,
  no wrap. `--format` still selects the endpoint surface, so `--help
  --format json` prints text help. An unknown help path still prints the
  text error on stderr and exits 2. LEARN MORE names the new form.
- 2026-11-02: `auth-status plan [<credential>] [--all] [--table] [--parallel <n>]`.
  It shows the plan, seat, role, usage windows with reset times, and
  overage for each stored credential whose provider plugin has a
  `fetchAccountPlan` hook. It calls account endpoints only, so it spends no
  model quota. It refreshes an expired OAuth token first and retries once
  on HTTP 401. It marks credentials that share one account and
  organization, because they share one quota. Rows with no plan lookup are
  hidden unless you pass `--all` or name one credential. `--parallel` is 4
  by default, 8 at most.
- 2026-11-02: `bun run compile:dev`, `bun run compile:release`, and
  `bun run compile:release:all` build a standalone binary into `dist/`
  (`scripts/compile.ts`). `compile:dev` bundles the core working tree at
  `../minimal-agent-core`. `compile:release` bundles a `git archive` of the
  core commit pinned in `package.json`. `compile:release:all` builds every
  release target (darwin-arm64, darwin-x64, linux-x64, linux-arm64). The
  binary does not read `bunfig.toml` or `.env` from its cwd. Each native
  build is smoke-tested (`--help`, `plugins`) and then checked by
  `scripts/compile-e2e.sh`. Only a build that passes replaces the binary at
  the output path. `compile:release` fails its checks until the core pin
  holds the core embedded-prompts and host-core-modules commits.
- 2026-11-02: `scripts/compile-e2e.sh [BINARY]` runs a compiled binary the
  way a user does: a copy outside the repo, a fresh HOME, a hostile
  `bunfig.toml` and `.env` in the cwd, a disk plugin that imports core,
  `-p`, and the REPL in tmux (skipped without tmux). The default binary is
  `dist/minimal-agent`.

### Fixed

- 2026-11-20: **A paste with tab characters no longer stacks copies of the
  prompt frame.** Text such as `cat -n` output (a line number, a tab, the
  line) left one more `❯ ─── ^ N more lines` row on screen at each repaint.
  The editor counted 0 cells for a tab, but the terminal moves a tab to its
  next tab stop. The row was then wider on screen than measured, it wrapped,
  and the live-area erase stopped one row short. Now the editor paints a tab
  as spaces up to the next 8-cell stop, counted from the start of the line
  content, and the cursor, the row count and the up/down arrows use the same
  width. The buffer keeps the tab, so the submitted text does not change.
  Show-hidden mode paints one `→` in the first cell of a tab. Status,
  decoration and footer rows get one space for each tab.
- 2026-11-18: `compile:dev` and `compile:release` failed at e2e check 9
  with `SpawnAgent: no child request reached the mock model`, and wrote no
  binary. The binary was correct. The mock model found the child request by
  the words `leaf worker` in the sub-agent prompt, and the plugins changed
  that prompt to `leaf sub-agent`. The mock then counted the child request
  as a parent request. Now the mock finds the child by the task text that
  the mock itself sends in `SubAgentsSpawnAgent`, at the start of the
  request. It does not read the prompt text of the plugin.
- 2026-11-18: **Tests that start the CLI in a temp home no longer download
  plugin binaries.** `tempHomeSpawnEnv()` now also sets
  `MINIMAL_AGENT_NO_BINARY_SETUP=1`. A run with the startup header (the REPL)
  in a fresh home installed every plugin binary again: in
  `plugin-ui-routes.test.ts` that download was 6.6 s of a 7 s test, and on a
  busy machine the child hit its 30 s limit. The test now takes about 0.3 s.
  Only test support changes.
- 2026-11-18: a `⚠ warn` or `✗ error` block no longer starts on the row of
  the response that is streaming. Before, the diagnostic sink wrote to
  stderr, the stdio interceptor turned that into `writeStream`, and the
  block began where the last response row ended: `Hi again! What would
  you like to work on? …  ⚠ warn  cache.anomaly · 08:08:25`. Now the sink
  writes through the new `Compositor.writeBlock`. It holds the block
  until the row ends (the next line feed of the response, or the end of
  the turn) and then writes it on rows of its own. It does not end the
  row itself: mdstream rewrites its open row at the line feed, so a line
  feed in between left the raw text in scrollback twice. Print mode and
  runs without the live area still write the sink to stderr.

- 2026-11-18: `/provider` (and `/credential-name`) take a credential name
  that has spaces, such as `anthropic:Anthropic Plan (OAuth)`. Before, the
  argument was split on each space, so such a credential could not be
  selected, also not in quotes. Now the credential is the longest start of
  the argument that names a stored credential, and the rest is the model;
  a quoted name (`"..."` or `'...'`) also works. The list from `/provider`
  shows a name with spaces in quotes, so a copied line is a working
  argument. `/model` and `/effort` accept a quoted value too.

- 2026-11-13: a live area taller than the terminal no longer repeats in
  scrollback. The compositor now clips the frame to the terminal rows
  minus 2, drops footer rows first, and shows `… +N more rows`. Before,
  a tall footer (for example a 6-worker fleet panel in a 13-row window)
  left a copy of the status and queue rows in scrollback on each spinner
  frame, a blank row on each footer tick, and blank rows between tool
  output rows. With no row count from the terminal, the compositor reads
  `$LINES`.
- 2026-11-02: the CLI version comes from a static import of its
  `package.json`. A compiled binary now shows the same version as a run
  from source. Before, it read `package.json` from disk and a binary
  showed `0.0.0`.
- 2026-11-01: a second `--resume` keeps each tool call that a kill cut off,
  with its note, once and in place. Before, the second resume dropped the
  cut-off `tool_use`. The fix needs core `cdbb483`.
- 2026-11-01: plugin `ui` modules load by the path text. Under a linked
  path (for example macOS `/var` to `/private/var`), plugin styles from
  `ui.setup` now reach the handler.
- 2026-11-01: a plain Edit or Write diff from core gets diff colors when no
  code highlighter is active (S41).

### Changed

- 2026-11-18: Docs only. `AGENTS.md` no longer points to the umbrella
  `bun run link:reset`, which is removed: inside the umbrella, an install in
  this repo is the root workspace install, so that command put the local core
  link back and did not test the pin. To test the committed pin and
  `bun.lock`, use the umbrella `bun run pins:verify cli`. To update
  `bun.lock` after a dependency change, use `bun run pins:lock cli`.

- 2026-11-11: Plugin roots are now 3 tiers: project
  (`<cwd>/.agents/minimal-agent/plugins`), user (`~/.minimal-agent/plugins`),
  and embedded (`<cli>/plugins` plus the `../minimal-agent-plugins` checkout or
  the `MINIMAL_AGENT_PLUGIN_SIBLINGS` dirs). Precedence: project, user,
  embedded. The home tier `~/.agents/plugins` is removed, and the CLI no
  longer reads `<cwd>/.agents/plugins`. If one of these old roots holds plugin
  packages, the CLI prints an "ignored legacy plugin root" warning (scrollback
  and file log) and moves nothing. When a checkout holds a plugin package (dev
  mode), the user tier is empty and the CLI does not clone the plugins repo.
  Install mode keeps the first-run clone (`pluginSync`,
  `MINIMAL_AGENT_NO_PLUGIN_SYNC=1`).
- 2026-11-04: root `--help` uses the new layout: USAGE, EXAMPLES,
  COMMANDS, FLAGS, ENVIRONMENT, PLUGIN NOTES, LEARN MORE. COMMANDS lists
  each top-level command with its summary, under its group. FLAGS lists
  the global flags under their group headings. Each row shows a short
  summary plus the default and the env name. Long notes moved to command
  help. The Auth and Info sections are gone: `--auth-method`, `--email`,
  and `--name` are in `login --help`, `--print-format` is in
  `providers models --help`. ENVIRONMENT shows bare names (`DEBUG`, not
  `DEBUG=1`) with the value in the summary. The URL moved to LEARN MORE.
- 2026-11-04: `<cmd> --help`, `<cmd> -h` and `help <cmd>` now print command
  help instead of root help. `help --help` and `help -h` print the help
  command's own help. `help <unknown>` and `<cmd> <unknown> --help` print an
  error and one hint line with suggestions on stderr and exit 2 (before:
  root help, exit 0).
- 2026-11-03: `--help` text fixes. The `Start here` and `Command map`
  columns line up. The `Docs` section names the real paths (this repo has
  `CHANGELOG.md` and `docs/tui/`, the other docs are in core). New env
  rows: `MINIMAL_AGENT_LOG_STDERR`, `MINIMAL_AGENT_PLUGIN_SIBLINGS`,
  `MINIMAL_AGENT_AUTO_ASK`, `MINIMAL_AGENT_AUTO_COMPACT`. The `NERD_FONT`
  row is gone (no code reads it). `--print-format` says it applies to
  `providers models`. The disabled-plugin row lists every plugin that ships
  off.
- 2026-11-01: `--list-plugins` (`plugins list`) also lists the plugins in the
  dev checkout root: `../minimal-agent-plugins` next to the CLI repo, or the
  dirs in `MINIMAL_AGENT_PLUGIN_SIBLINGS` (S40). Before, it did not show them.
- 2026-11-01: only the interactive REPL loads plugin `ui` modules and passes
  the terminal handler env (S35). Host mode, `--prompt`, and the json routes
  import no `ui` module.
- 2026-11-01: the plugin module loader checks real paths (S35). It refuses
  core code (the installed core package, or any dir whose `package.json`
  names `@minimal-agent/core`) and any module outside the plugin root.

### Added

- 2026-10-31: `src/architecture/flag-ownership.test.ts` (spec S26). No flag
  name is defined both in core config and in the CLI flag specs. Core's
  migration manifest classifies both sides: core config is the installed
  core's `src/config/` (plus files the manifest keeps there), and the CLI
  flag specs are this repo's `src/` plus the installed core files the
  manifest sends to the CLI. Core files are read through the installed
  `@minimal-agent/core` package, so the check holds after the group move.
  Core is pinned to main `bb2d318`, which splits the system-prompt override
  keys (core config) from their CLI flags.

- 2026-10-31: Runtime dependency on `@minimal-agent/core`, installed from a
  `git+ssh` URL and pinned to a commit. `core-public-contract.ts` is now `exported`: every
  contract subpath, including `./plugin-api`, resolves from the installed
  package. `core-dependency.test.ts` enforces the pin and smoke-tests the
  public subpaths. Core is private, so CI and release clone it with a
  read-only deploy key on minimal-agent-core (secret `CORE_DEPLOY_KEY`, no
  personal access token), with GitHub's SSH host key pinned. The `git+ssh`
  form matters: Bun fetches `git+https` GitHub URLs as API tarballs, which
  ignore git credentials.

- 2026-08-07 (commit `1309859`): Standalone scaffold. Bun package with
  package/tooling/CI/release workflows, commit hooks, injected I/O smoke tests,
  and AST-enforced core import ratchets backed by a genuine-Node preflight for
  the TypeScript 7 `typescript/unstable/*` API (exact-pinned 7.0.2,
  `engines.node >=22.18.0`). Zero runtime dependencies. Proprietary license.
