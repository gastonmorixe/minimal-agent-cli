# minimal-agent-cli

The terminal and process host for minimal-agent. This repo owns the
`minimal-agent` bin, argument parsing, the REPL and TUI, stdout and stderr
output, startup, plugin root discovery, process exit, and `--host-mode`.

The engine is the library package `@minimal-agent/core`, in
[gastonmorixe/minimal-agent-core](https://github.com/gastonmorixe/minimal-agent-core).
First-party plugins are in
[gastonmorixe/minimal-agent-plugins](https://github.com/gastonmorixe/minimal-agent-plugins).

## Work in the monorepo

This repo is a git submodule of
[gastonmorixe/minimal-agent](https://github.com/gastonmorixe/minimal-agent)
(the monorepo). Do the daily work there, not in a clone of this repo alone.
Its [README](https://github.com/gastonmorixe/minimal-agent#readme) has the
full workflow. The parts that matter for the cli:

- **Install once, at the monorepo root.** `bun install` there links the
  local core checkout into this repo, and the CLI loads the local plugins
  checkout. `bun run start` at the root runs the CLI on your local core and
  plugins. An edit in any of the three is live at the next start, with no
  commit and no pin to move. `bun install` in this folder is the same root
  install.
- **Run `bun run hooks` once after a clone**, at the monorepo root. It sets
  up the commit message hook. `bun install` does that too, but not when
  lifecycle scripts are off on your machine.
- **Make a branch before you commit.** The monorepo checks out each
  submodule at one recorded commit, on no branch (a "detached HEAD"). Run
  `git switch -c <name>` first. A commit on no branch is hard to find again.
- **Land here first, then record it.** Push the commit to `main` of this
  repo. Then, at the monorepo root, run `git add minimal-agent-cli`, commit
  and push. The monorepo CI is the full gate.
- **Do not edit the core pin by hand.** `package.json` and `bun.lock` name
  one core commit, for an install of this repo alone and for a release
  build. After a core change lands, `bun run pins:core` at the monorepo root
  moves it here, in plugins and in web together.
- **After a dependency change, run `bun run pins:lock`** at the monorepo
  root. The root install does not update the `bun.lock` of this repo.
  `pins:lock` does. Commit that file here.
- **`bun run pins`** at the monorepo root shows the state of every pin and
  the next command to run.

In a clone of this repo alone, `bun install` gets core at the pinned commit,
and the commands below work the same. There is then no plugins checkout next
to the CLI, so the CLI clones the plugins repo (see "First run").

## Requirements

Requires Bun 1.5.0 or newer. The product itself runs on Bun. Architecture checks additionally require Node 22.18.0 or newer because they execute TypeScript source with Node's built-in type stripping. Set `NODE=/path/to/node` to select a compatible executable.

The architecture checker also imports the explicitly unstable `typescript/unstable/ast` and `typescript/unstable/sync` surfaces. TypeScript is therefore pinned exactly to 7.0.2. Updating TypeScript or the architecture-check Node baseline may require coordinated checker changes.

`bun install` reads private git dependencies (`@minimal-agent/core`,
`@minimal-agent/config`), so it needs `git` and SSH access to GitHub.

Optional at run time: `git`, for the first-run clone of the extended
plugins, and `mdstream` for Markdown rendering (the CLI downloads it on
first run).

## Run the CLI

```sh
bun install                  # at the monorepo root: links the local core. In a clone of this repo alone: core at the pinned commit
bun run src/index.ts --help  # show every command and flag
bun run src/index.ts         # interactive REPL
bun run start -- --help      # the same entry point, through package.json
./ma --help                  # the same entry point, through the root script
```

`./ma` resolves its own location through symlinks and keeps your working
directory, so `ln -sf "$PWD/ma" ~/.local/bin/ma` makes it runnable anywhere.

The bin is `src/index.ts` (`package.json#bin`, name `minimal-agent`). It calls
`src/main.ts`, which does the startup work.

### Start it in a project folder

From source, start the CLI in a project folder with `ma`, or give `bun` these
flags before the script path (the `=` is mandatory):

```sh
cd /path/to/project
ma
bun --config=/dev/null --no-env-file --no-install --tsconfig-override=/dev/null /path/to/minimal-agent-cli/src/index.ts
```

> **Warning:** Do not run `bun /path/to/minimal-agent-cli/src/index.ts`
> without the flags in a folder that you do not trust. Bun reads the files of
> that folder before the first line of the CLI. The `paths` of a
> `tsconfig.json` or `jsconfig.json` (also in a parent folder) can replace
> `src/index.ts` with a file of the project, a `preload` in `bunfig.toml` runs
> code, and `.env` sets env variables. Bun can also install a missing
> package from the registry that a project `.npmrc` names. The CLI cannot stop
> this, because it did not start yet, and there is no trust prompt.

The CLI also asks before it loads the plugins of a project, see "Trust for
project plugins". The flags and that question do not make an untrusted folder
fully safe: tools and commands of a session run in that folder.

`ma`, the installed `minimal-agent` bin, and each agent, background runner and
plugin script that core `selfSpawn` starts from source pass the flags. A
command that a plugin manifest, a hook or a user script names runs as it is:
if it starts `bun`, put the flags in its shebang or command. So the CLI does not get variables from the
`.env` of the project. Export them in your shell. A compiled binary does not
read these files and needs no flags. A plugin that runs from source cannot use
the `paths` of its own `tsconfig.json`, and Bun does not install its missing
packages: run `bun install` in the plugin. If you set `MINIMAL_AGENT_BIN` or
`MINIMAL_AGENT_BG_RUNTIME` to a `bun` command, put the flags in the value.

One prompt, then exit:

```sh
bun run src/index.ts "explain this repo in five bullets"
bun run src/index.ts --prompt "list the files touched in the last commit"
echo "summarize stdin" | bun run src/index.ts -
bun run src/index.ts -p "hi" --output-format stream-json
```

If the model completes a turn without an answer, text mode writes a warning to stderr.
`json` and `stream-json` emit a `reply_empty` notice and set `emptyReply: true` on the final result.
`open-responses` includes `reply_empty` in `metadata.notice`. The notice does not change the exit code.
The terminal UI stays quiet after tool calls.

Other commands (`--help` anywhere prints the full help):

- **Resume:** `resume <sid|last>` (alias `--resume`), `resume-same <sid|last>`
- **Sessions:** `sessions [query]`, `sessions dump <sid|last>` (alias `--dump`)
- **Usage:** `usage [today|last-day|last-month|ytd|year|all]`
- **Providers and models:** `providers`, `providers models` (alias
  `--list-models`), `providers models-live`
- **Plugins:** `plugins list`
- **Login:** `login [provider]`, `logout [provider]` (also
  `provider <id> login`, `provider <id> logout`), `auth-status`
- **Credentials:** `auth-status plan`, `auth-status refresh`,
  `auth-status refresh-all`, `auth-status prune --dry-run`
- **Local:** `version`, `spinners`, `flags`, `help <command>`
- **Update:** `update` replaces a compiled binary with a newer release (see
  "Releases")

Useful flags:

- **Model:** `--model <id>` (alias `-m`, use with `--provider <id>`)
- **Effort:** `--effort <low|medium|high|xhigh|max>` (alias `-e`)
- **Fast mode:** `--fast` (alias `-F`)
- **Non-interactive output:** `-p <text>` with
  `--output-format <text|json|stream-json>`
- **Tools:** `--tools <names>` to offer only these tools, `--no-tools` for none
- **Mode:** `--mode <id|none>`. A run with `-p` or piped input starts in
  `ask`, and nothing can change the mode during that run. The `ask` mode refuses
  `Edit`, `Write` and each skill tool that can change or send data. To let a
  script use such a tool, pass `--mode none`, or allow that one tool in the
  config: `plugins.ask-mode.modes.ask.permissions.allow: ["*", "<ToolName>"]`
- **Dry run:** `--dry-run` prints the model request as JSON and does not send it
- **Debug logging:** `--debug`
- **Skip quota check:** `--skip-quota`
- **Delta proxy:** `--proxy-speedup-endpoint <url>`, `--proxy-speedup-key <key>`, `--proxy-speedup-upstream <url>`, `--proxy-speedup-surface <id>` (see "Delta proxy")

### Exit codes and retries

A one-shot run (`-p`, piped input or a prompt argument) ends with one of these codes:

| Code | Meaning |
| ---: | --- |
| 0 | The run completed. Also when the answer stops at the output limit, and for a refusal |
| 1 | The run failed, the answer is incomplete (cut), or it does not match `--output-schema` |
| 2 | Wrong option or option value |
| 130 | Stopped by Ctrl+C (SIGINT) |
| 143 | Stopped by SIGTERM |

With code 1, stderr or the JSON output gives the reason. To find an answer that stopped
at the output limit, read `stopReason` in the `result` line of `--output-format json`:
it is `max_tokens`. 130 and 143 are the codes that a shell shows for a run that a signal
stopped.

The CLI sends a failed request again by itself:

- **Connection fault, server error, rate limit or empty body:** no limit. The wait
  grows to 60 s. A longer wait that the server asks for wins.
- **Reply that was cut before an answer (for example after only reasoning) or inside a
  tool call:** at most 3 more times, then the run stops with code 1.
- **Reply that was cut in the answer:** the text stays and the run continues one time. A second cut in a row
  stops the run with code 1.
- **Permanent error (for example a refused request):** not sent again, code 1.

If a normal reply ends without an answer, the CLI can ask once more. It skips this step
after a tool call or when continuing an unfinished turn from a checkpoint. If the reply
stays empty, one-shot text warns on stderr. Structured output reports `reply_empty`. The
notice does not change the exit code.

No option or variable limits the retries or the time of a run. To stop a run, press
Ctrl+C or send SIGTERM.

### First run

On a clean machine (no `~/.minimal-agent/` yet), sign in first:

```sh
bun run src/index.ts providers        # the provider ids
bun run src/index.ts login <provider> # or: provider <id> login
```

Credentials are written to `~/.minimal-agent/auth.jsonc`. With no credential,
a start stops with `fatal: no provider credentials found` and names the login
command. It does not start a sign-in for you. A first interactive start can
show a setup card that lists a sign-in step: that step is the `login` command
above.

The CLI does two setup steps by itself, one time:

- **The extended plugins.** A run from source with no plugins checkout next
  to it (install mode) clones the plugins repo into
  `~/.minimal-agent/plugins/`. An interactive start does it, and so does a
  command that lists plugins or providers (`providers`, `plugins list`). A
  `-p` run does not. In the monorepo (dev mode) and in a compiled binary
  there is no clone.
- **`mdstream`**, the Markdown renderer. An interactive start downloads it
  into `~/.minimal-agent/bin/`, with a limit of 20 s. After the limit, the CLI
  starts with plain output. `MINIMAL_AGENT_NO_BINARY_SETUP=1` skips the download
  and the check for a newer release.

The two steps are best-effort: with no network or no `git`, the CLI does not
crash. But the providers are in the plugins repo, so a run from source with
no clone and no checkout has no provider.

### Sub-agent tools

By default, the lead's `--tools` list limits each specialist's role tools.
To remove this limit for specialists, start the lead with:

```bash
minimal-agent --tools Read,SubAgentsSpawnAgent,SubAgentsAgentResult --subagent-unclamped-tools
```

The lead can start an `explorer` that uses `Grep` but cannot call `Grep`
directly. The role, mode and enabled plugins still limit tool access.
Workers without a role tool list still inherit the lead's selection.

> **Warning:** Use this option only for trusted tasks. The lead can ask a
> `worker` to edit files even if the lead has no `Edit` tool.

Set `MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS=1` or set `subagentUnclampedTools`
to `true` in config for the same effect. Use `--no-subagent-unclamped-tools`
to restore the default for a run.

## Host mode (`--host-mode`)

`--host-mode <id>` gives the whole process to a plugin host mode after full
boot. A plugin declares the mode in its manifest `hostModes[]`. stdin and
stdout carry the protocol, and logs go to stderr. Every argument after the id
goes to the host mode. You cannot combine it with `--prompt`, `-p`, or a stdin
prompt.

Run the agent as an ACP (Agent Client Protocol) server for an editor:

```sh
bun run src/index.ts --host-mode acp
bun run src/index.ts --host-mode acp --approval
```

The `acp` mode comes from `ma-acp-plugin` in the plugins repo. The plugin must
be loaded and enabled. `--approval` is a host-mode argument. It turns on the
approval gate (`session/request_permission`) before each tool call. It is off
by default. See the
[ma-acp-plugin README](https://github.com/gastonmorixe/minimal-agent-plugins/blob/main/ma-acp-plugin/README.md).

## System-prompt overrides

Each model-facing part of the system prompt can be replaced or omitted at
startup. Every part has three forms, resolved with precedence CLI > env >
config > default:

- **Replace inline:** `--system-<part> "<text>"`
- **Replace from file:** `--system-<part>-file <path.md>`
- **Omit:** `--no-system-<part>` (or pass an empty string `--system-<part> ""`)

The controllable parts:

| Part | Flag | Config key | Env var |
| --- | --- | --- | --- |
| Whole core prompt | `--system-prompt` | `systemPrompt.full` | `MINIMAL_AGENT_SYSTEM_PROMPT` |
| Neutral identity | `--system-identity` | `systemPrompt.identity` | `MINIMAL_AGENT_SYSTEM_IDENTITY` |
| Base instructions | `--system-instructions` | `systemPrompt.instructions` | `MINIMAL_AGENT_SYSTEM_INSTRUCTIONS` |
| Session context (plugin prompts) | `--system-session-context` | `systemPrompt.sessionContext` | `MINIMAL_AGENT_SYSTEM_SESSION_CONTEXT` |
| Provider preamble | `--provider-system-preamble` | `systemPrompt.providerPreamble` | `MINIMAL_AGENT_PROVIDER_SYSTEM_PREAMBLE` |

`--system-prompt` replaces the entire core-controllable body, so individual part
overrides are ignored when it is set (the provider preamble is unaffected).

The provider preamble is server-validated on some plans (e.g. Anthropic OAuth),
so replacing or omitting it is refused unless you also pass
`--unsafe-system-prompt-overrides`. In config, a `false` or `null` value means
omit, a string means replace, and `<part>File` names a file to read.

Conflicting flags (e.g. `--system-instructions` together with
`--system-instructions-file`, or a missing `--system-*-file` path) fail fast at
startup with exit code 2.

## Any OpenAI-compatible endpoint (no plugin)

To reach a local runtime (LM Studio, vLLM, MLX) or a custom proxy without
writing a plugin, use the `generic-endpoint` provider with flags:

```sh
minimal-agent --provider generic-endpoint \
  --model my-local-model \
  --format openai-chat-completions \
  --endpoint http://localhost:1234/v1/chat/completions \
  --auth-type api-key --api-key "$MY_KEY"
```

`--format` accepts any registered wire surface (today: `openai-chat-completions` and `openai-chat-delta`).
`--auth-type` is `api-key` / `bearer` / `none` / `custom-header` (pair the last
with `--auth-header`). `--provider-model` overrides the wire model id, and
`--effort-levels "low,medium,high"` lets `--effort` pass through for a reasoning
backend. `MINIMAL_AGENT_TOKENIZER` sets the tokenizer family for the token
estimate (for example `qwen` or `llama3`. See the generic-endpoint plugin
README). An unknown name stops the start with an error. Every flag has a `MINIMAL_AGENT_*` env and config equivalent. A plaintext
`http://` endpoint is auto-routed to HTTP/1.1 (the default HTTP/2 transport can't
talk to a plain HTTP/1.1 server). See
[`docs/2026-07-09-generic-endpoint-and-surface-codecs.md`](https://github.com/gastonmorixe/minimal-agent-core/blob/main/docs/2026-07-09-generic-endpoint-and-surface-codecs.md).

## Delta proxy

To route chat traffic through a [delta proxy](https://github.com/gastonmorixe/minimal-agent-delta-proxy), pass `--proxy-speedup-endpoint`.

With `--provider`, the CLI keeps that provider and its stored credential, and sends its requests through the proxy. The model must use Chat Completions. The upstream comes from the provider, so no `--api-key` and no `--proxy-speedup-upstream` is necessary:

```sh
minimal-agent \
  --provider opencode-go --model deepseek-v4.1-flash \
  --credential-name me@example.com \
  --proxy-speedup-endpoint https://delta-proxy.example.com \
  --proxy-speedup-key "$DELTA_PROXY_KEY"
```

Without `--provider`, the CLI uses the `generic-endpoint` provider with the `openai-chat-delta` surface:

```sh
minimal-agent \
  --proxy-speedup-endpoint https://delta-proxy.example.com \
  --proxy-speedup-key "$DELTA_PROXY_KEY" \
  --proxy-speedup-upstream https://api.openai.com/v1 \
  --api-key "$OPENAI_API_KEY" \
  --model gpt-4o
```

| Flag | Env var | Default | Meaning |
| --- | --- | --- | --- |
| `--proxy-speedup-endpoint <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT` | none (necessary to activate) | Delta proxy endpoint URL, with no `/v1` at the end. The CLI adds `/v1/delta/chat/completions`. |
| `--proxy-speedup-key <key>` | `MINIMAL_AGENT_PROXY_SPEEDUP_KEY` | unset (no header) | Delta proxy key, sent as `X-Delta-Proxy-Key`. |
| `--proxy-speedup-upstream <url>` | `MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM` | the provider URL with `--provider`, else unset (the proxy default) | Provider endpoint, sent as `X-Delta-Upstream`. A base URL or a full `.../chat/completions` URL. With a native `--provider`, only the flag works: the env var is ignored, with a warning. |
| `--proxy-speedup-surface <id>` | `MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE` | `openai-chat-delta` | Wire surface id override. |

The request has two separate credentials:

1. The proxy key goes only in `X-Delta-Proxy-Key`. It never goes in `Authorization`.
2. With a native `--provider`, the provider credential is the stored one, and `--api-key` is ignored with a warning. Without it, the provider key comes from the normal sources (`--api-key`, `MINIMAL_AGENT_API_KEY`, `apiKey` in the config file) with the normal `--auth-type` and `--auth-header` settings. It goes in the provider header (`Authorization: Bearer <key>` by default). The proxy forwards it to the upstream unchanged.

The proxy never forwards an `x-delta-*` header. An explicit `--provider` turns off the env-only form. A session does not save the proxy settings, so give the flags again with `--resume`. Put the flags before `--host-mode`: the args after it go to the host mode. See [`docs/proxy-speedup.md`](docs/proxy-speedup.md) for the full resolution rules.

## Config

User config lives at:

```txt
~/.minimal-agent/config.jsonc
```

Set `MINIMAL_AGENT_CONFIG` to point at another file. Edit it interactively with
the `/config` command.

Example:

```jsonc
{
  "model": "<model-id>",
  "provider": "<provider-id>",
  "effort": "high",
  "thinkingDisplay": "summarized",
  "spinner": "breathing",
  "formatter": "mdstream",
  "autoAsk": true,
  "skipQuota": false,
  "systemPrompt": {
    "instructionsFile": "~/prompts/my-instructions.md",
    "sessionContext": false
  },
  "plugins": {
    "web-search": {
      "enabled": true,
      "providers": ["brave"],
      "defaults": {
        "count": 5,
        "safesearch": "moderate",
        "country": "ALL",
        "lang": "en"
      },
      "brave": {
        "apiKeyEnv": "BRAVE_API_KEY"
      }
    }
  }
}
```

Precedence is:

```txt
CLI flag > env var > config file > built-in default
```

Disable a plugin with its manifest id in config:

```jsonc
{
  "plugins": {
    "web-search": {
      "enabled": false
    }
  }
}
```

For a single run, use CLI flags (same precedence as other options: CLI > env > config):

```bash
minimal-agent --disable-plugin web-search,memory -p "review this"
minimal-agent --enable-plugin interleave-thinking
minimal-agent plugins list    # discover installed plugin ids (incl. the dev checkout root)
```

Environment mirrors:

- **`MINIMAL_AGENT_DISABLE_PLUGINS`:** Comma-separated ids to skip (same as `--disable-plugin`).
- **`MINIMAL_AGENT_ENABLE_PLUGINS`:** Comma-separated ids to force on (same as `--enable-plugin`).

### Platform whitelists

A plugin (or a single tool) can opt into a whitelist of platforms it works on
via a `platforms` field in `manifest.json`. It defaults to all platforms when
absent. Buckets are `macos`, `linux` (the POSIX/UNIX-like bucket, also covering
the BSDs, illumos, AIX), and `windows`.

```jsonc
{
  "id": "ma-chrome-cdp",
  "platforms": ["macos"],        // whole plugin only loads on macOS
  "headless": {
    "tools": [
      { "id": "t", "platforms": ["macos", "linux"], /* this tool gates separately */ }
    ]
  }
}
```

A plugin-level whitelist gates the whole package (tools, modes, hooks, prompt).
A tool-level whitelist gates just that tool and is ANDed with the plugin's. The
host detects the platform from `process.platform`. Override it for a run with
`--platform <macos|linux|windows|all>` or `MINIMAL_AGENT_PLATFORM` (CLI > env >
detected). `all` (also `any`/`*`) bypasses gating entirely. Platform gating is a
hard capability constraint, so unlike `--enable-plugin` it is not overridden by a
force-enable. Name the right platform or use `all`.

## Environment

Common environment variables:

- **`DEBUG=1`:** Log request and response debug output as Debug diagnostics (session log file). `--debug` mirrors them to stderr in print mode only. `MINIMAL_AGENT_LOG_STDERR=1` mirrors them in any mode.
- **`MINIMAL_AGENT_LOG_STDERR=1`:** Mirror every diagnostic to stderr.
- **`VERBOSE=1`:** Avoid truncating debug output.
- **`MINIMAL_AGENT_CONFIG`:** Use a custom config file.
- **`MINIMAL_AGENT_TRANSPORT`:** Select `http2` (default) or `fetch`. With `fetch`, the OpenAI WebSocket is off.
- **`MINIMAL_AGENT_OPENAI_WEBSOCKET=1`:** Use a WebSocket for OpenAI Responses (default off). It sends only the new items of a turn. It does not use `HTTPS_PROXY`.
- **`MINIMAL_AGENT_OPENAI_CHATGPT_UPLOADS=0`:** Turn off OpenAI file uploads with the ChatGPT login (default on). Each value other than `1`, `true`, `on` and `yes` turns them off. An empty value keeps them on. Uploaded files stay on your ChatGPT account, and we know no call that deletes them. This variable does not apply to an API key.
- **`MINIMAL_AGENT_FILES_API_THRESHOLD_BYTES`:** Upload each image or file of this size or more, in bytes (`0` uploads each one). The OpenAI and Anthropic plugins read it. When it is not set, Anthropic uploads from 10 bytes. OpenAI uploads each file of 100 KB or more, but only when the request has 4 MB or more of files. A value turns off this 4 MB rule.
- **`MINIMAL_AGENT_ALLOW_FETCH_FALLBACK=1`:** Permit fetch fallback after an HTTP/2 failure.
- **`MINIMAL_AGENT_NET_DBG=1`:** Mirror raw HTTP traffic to `~/.minimal-agent/net-dbg/` (honors `MINIMAL_AGENT_HOME`).
- **`MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS`:** Mid-stream idle limit in ms (default 30 s; minimum 1 s).
- **`MINIMAL_AGENT_SILENT_BLOCK_IDLE_TIMEOUT_MS`:** Idle limit in ms while a thinking or tool-input block is open (default 300 s, or 90 s after a keepalive ping inside the block; minimum 1 s).
- **`MINIMAL_AGENT_RESPONSE_HEADERS_TIMEOUT_MS`:** Base limit in ms before the response headers arrive (default 60 s for a remote host; it doubles for each retry, up to 240 s). After the headers arrive, or for a local or LAN host, the default is 120 s. Minimum 5 s. Increase it for big uploads on a slow link.
- **`MINIMAL_AGENT_SPINNER`:** Select the spinner preset (`minimal-agent spinners` lists them).
- **`MINIMAL_AGENT_MODEL`:** Select the model (same as `--model`).
- **`MINIMAL_AGENT_PROVIDER`:** Select the provider (same as `--provider`).
- **`MINIMAL_AGENT_EFFORT`:** Set reasoning effort (`low`…`max`).
- **`MINIMAL_AGENT_FAST=1`:** Opt into fast-mode dispatch where the model supports it.
- **`MINIMAL_AGENT_THINKING_DISPLAY`:** Set `summarized` or `omitted`.
- **`MINIMAL_AGENT_NO_LIVE_AREA=1`:** Use the legacy raw input path.
- **`MINIMAL_AGENT_AUTO_ASK=0`:** Disable automatic ASK mode detection.
- **`MINIMAL_AGENT_AUTO_COMPACT=0`:** Disable auto compact on a context overflow.
- **`MINIMAL_AGENT_SHOW_HIDDEN_CHARS=1`:** Show spaces, tabs, and newlines in the editor.
- **`MINIMAL_AGENT_SKIP_QUOTA=1`:** Skip the startup quota check.
- **`MINIMAL_AGENT_NO_PLUGIN_SYNC=1`:** Skip the first-run plugin clone.
- **`MINIMAL_AGENT_TRUST_PROJECT_PLUGINS=1`:** Load project plugins with no question in **every** project. For one project, use `--trust-project-plugins`. See "Trust for project plugins".
- **`MINIMAL_AGENT_NO_BINARY_SETUP=1`:** Skip the download of `mdstream` and of plugin binaries.
- **`MINIMAL_AGENT_PLUGIN_SIBLINGS`:** Plugin checkout dirs for dev mode, colon separated.
- **`MINIMAL_AGENT_PLUGINS_REPO`:** Git URL for the extended plugins repo (fork/mirror).
- **`MINIMAL_AGENT_GITHUB_TOKEN`:** Token for cloning a private plugins repo (falls back to `GITHUB_TOKEN` / `GH_TOKEN` / `gh auth token`).
- **`MINIMAL_AGENT_DISABLE_CRON=1`:** Disable the schedule plugin (heartbeat inert, cron tools refuse).
- **`MINIMAL_AGENT_CRON_DIR`:** Relocate the schedule store (default `~/.minimal-agent/sessions`).
- **`MINIMAL_AGENT_PROXY_SPEEDUP_ENDPOINT`:** Delta proxy endpoint URL (same as `--proxy-speedup-endpoint`).
- **`MINIMAL_AGENT_PROXY_SPEEDUP_KEY`:** Delta proxy key, sent as `X-Delta-Proxy-Key` (same as `--proxy-speedup-key`).
- **`MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM`:** Delta proxy upstream URL, sent as `X-Delta-Upstream` (same as `--proxy-speedup-upstream`). Ignored when `--proxy-speedup-endpoint` is used with a native `--provider`.
- **`MINIMAL_AGENT_PROXY_SPEEDUP_SURFACE`:** Delta proxy wire surface id (same as `--proxy-speedup-surface`).

`minimal-agent --help` prints more. A plugin can read variables that are not
in that list: the README of the plugin has them.

## Extended plugins

The first-party plugins (providers, modes, tools, and UI extras) live in
[`minimal-agent-plugins`][map]. Where the CLI gets them depends on how it
runs:

- **In the monorepo (dev mode):** from the `minimal-agent-plugins/` checkout
  next to this repo. No clone, no symlink.
- **A compiled binary:** all of them are built in. It needs no clone, and
  `~/.minimal-agent/plugins/` only holds your overrides.
- **From source with no plugins checkout next to it (install mode):** the
  CLI clones that repo once into `~/.minimal-agent/plugins/` (see "First
  run" for which commands do it). The clone is one-shot: once that directory
  has plugins it is never auto-pulled, so you stay in control. Update them
  yourself with `git -C ~/.minimal-agent/plugins pull`.

The CLI reads 3 plugin roots. Precedence: project, then user, then embedded.

- **Project:** `<cwd>/.agents/minimal-agent/plugins/`.
- **User:** `~/.minimal-agent/plugins/`, the clone above (install mode only).
- **Embedded:** the `../minimal-agent-plugins` checkout next to the CLI, or
  the dirs in `MINIMAL_AGENT_PLUGIN_SIBLINGS` (colon separated). A compiled
  binary also has its built-in plugins, below every disk root, so a project
  or user copy of a plugin id wins.

#### Trust for project plugins

A project plugin runs code with all your rights, and a cloned repo can bring
its own. So the CLI loads project plugins only after your approval:

- An interactive session shows the folder and the plugin ids, and asks. The
  default answer is no. It also names each plugin that replaces an installed
  one.
- The approval is in `~/.minimal-agent/project-plugins.json`. It is for one
  folder and for the content of all its files. After a change in a file, the
  CLI asks again. A git worktree is a different folder.
- A run that cannot ask (`-p`, piped input, ACP, a sub-agent, a command such
  as `plugins list`) uses an approval that exists. Without one it skips the
  project plugins and writes one line to stderr.
- `--trust-project-plugins` loads them for one run with no question.
  Sub-agents of that run in the same project get the same trust.
- `MINIMAL_AGENT_TRUST_PROJECT_PLUGINS=1` trusts the plugins of **every**
  project where a process with that value starts. Use it only where all
  projects are yours, for example in CI.

A plugin with a manifest path outside `.agents/minimal-agent/plugins/` cannot
be approved. The approval does not cover a file outside that folder that
plugin code imports or that a manifest gives to a command as an argument.
This includes packages in the `node_modules` of the
project: a `git pull` or an install there can change code that an approved
plugin runs, and the CLI does not ask again. The approval covers project
plugins only. After an edit of a file, the diagnostics plugin also starts the
diagnostics tools of the project (`node_modules/.bin/biome`, `tsgo`, `tsc`)
with no question, approved or not. Set `MINIMAL_AGENT_DIAGNOSTICS_DISABLED=1`
to turn that off.

Dev mode: when a checkout dir holds at least one plugin package (a subdir with
`manifest.json` or `provider.json`), the user tier is empty and the CLI does
not clone. The CLI does not read `~/.agents/plugins/` or
`<cwd>/.agents/plugins/`. If one of them holds plugin packages, the CLI prints
an "ignored legacy plugin root" warning and moves nothing.

That repo also ships, among others: `Fetch` (JS-rendering web fetch),
`Skill` ([Agent Skills][as] support), `Speak` (text-to-speech), background jobs,
a Chrome DevTools driver, a Mac control helper, inter-session intercom, and a
slash-command palette. Its
[README](https://github.com/gastonmorixe/minimal-agent-plugins#readme) lists
every plugin with its id.

[map]: https://github.com/gastonmorixe/minimal-agent-plugins
[as]: https://agentskills.io

Controls:

- **Disable the bootstrap:** `MINIMAL_AGENT_NO_PLUGIN_SYNC=1` (or
  `"pluginSync": false` in config).
- **Point at a fork / mirror:** `MINIMAL_AGENT_PLUGINS_REPO=<git-url>` (or
  `"pluginsRepo"` in config).
- **Private plugins repo:** the bootstrap authenticates with the first token it
  finds: `MINIMAL_AGENT_GITHUB_TOKEN`, then `GITHUB_TOKEN`, then `GH_TOKEN`,
  then `gh auth token`. The token is passed to `git` through an inline
  credential helper, so it never lands in `ps`, the clone URL, or the cloned
  `.git/config`.

Run WebSearch directly while debugging provider config (the paths are for
the monorepo layout):

```sh
bun run ../minimal-agent-plugins/ma-web-search-plugin/cli.ts "typescript 6 release notes" --limit 5
bun run ../minimal-agent-plugins/ma-web-search-plugin/cli.ts "EU AI act" --type news --format json
```

## Sessions

Sessions are append-only JSONL files in `~/.minimal-agent/sessions/`. The
session id shows at startup. Resume shows the previous conversation in
scrollback before it accepts new input.

```sh
bun run src/index.ts sessions
bun run src/index.ts resume last
bun run src/index.ts sessions dump last --dump-format md
bun run src/index.ts sessions inspect last --debug
bun run src/index.ts sessions inspect last --next --debug --verbose
```

`sessions inspect <sid|last>` prints one TUI request frame and exits. It does
not read a prompt, send a request or change the session. The default is the
compact debug view. `--verbose` expands the same frame with or without `--debug`.

The default reconstructs the history just before the last recorded assistant
response. `--next` shows the restored context without adding a user message.
Neither view runs live hooks. A matching local Messages or Responses network
capture can supply system text and tool definitions from the last round.
Without it, the frame says `history only`. Missing sections and counts refer
to the reconstruction, not the original wire request.

### Compacting context (/compact)

Use `/compact` to shrink model-facing history. Manual compact blocks. It finishes before the next turn runs.

Syntax:

```sh
/compact [mode] [tail=N] [focus="..."]
```

Modes:

- **remote**: Use the provider compact endpoint. With no endpoint, an error or an empty answer, it does the same as local. The notice shows why. No built-in provider has the endpoint on at this time.
- **tail**: Keep the last N messages verbatim. Makes no LLM call. Use it offline.
- **local**: Blocking LLM summary plus tail. This is the default. It uses one model request (more if the request must be sent again). When the summary request fails, the history does not change. When a send policy denies the request, or the model is unknown, a short checkpoint with no summary replaces the older messages, and the notice shows why.
- **fork**: Not implemented. It leaves history untouched and reports an error with branch guidance.

Defaults: mode is `local`. Tail is `6`. Examples: `/compact`, `/compact remote`, `/compact tail tail=0`, `/compact local tail=10 focus="auth work"`.

Auto compact runs on `context_length_exceeded`. It tries the provider endpoint first. With no result from it, the last messages stay with no summary, and a warning tells you. It retries the failed turn once. It is on by default. Set `MINIMAL_AGENT_AUTO_COMPACT=0` to turn it off.

Local summaries use a fixed 7-heading template: Goal, Constraints (verbatim), Decisions, Files and snippets, Errors and fixes, Pending tasks, Next step. The summarizer gets text only. It makes no tool calls.

## Debugging the wire

Use `--debug` when you want readable request and response summaries:

```sh
bun run src/index.ts --debug "what model are you"
```

The engine writes nothing to the terminal itself and formats no debug text.
Before each request, core publishes a typed `llm.requestWillSend` event
(`@minimal-agent/core/host/request-inspector`). Core builds the event only
when a host subscribes, so a run without `--debug` costs nothing. With
`--debug`, the CLI subscribes and renders the event:

- The REPL paints a colored request block above the prompt.
- Every mode writes the plain-text dump as Debug-severity
  `transport.request-dump` rows to the session log file
  (`~/.minimal-agent/logs/ma-session-<sid>.log`).
- `--debug` mirrors the rows to stderr in print mode only. Protocol mode
  (`--json`) keeps stderr clean. `MINIMAL_AGENT_LOG_STDERR=1` mirrors them
  in any mode.

Add `--verbose` to show the full text of each part, with line gutters,
instead of the 80-character previews.

Each part shows a faint size label, for example `1.2 kB · ~310 tok`: the
UTF-8 bytes of the text that goes on the wire for that part, and an
approximate token count from the provider estimator of the model (the
provider plugin sets it. The CLI reads it with
`@minimal-agent/core/host/token-estimate`). A model with no estimator shows
the bytes only, for example `1.2 kB`. This applies to header and body
rows (key + value), tools (name + description + JSON of `input_schema`),
system blocks (text), messages (content JSON) and, with `--verbose`, each
message content block. Each section header shows the section total, and the
frame header shows the request total. On a narrow row, the label goes away
to keep room for the preview.

Each tool also shows its parameter schema (from `input_schema`). The default
form adds one `params:` line, for example
`params: (path*: string, limit?: integer = 100, mode?: "text"|"bin")`
(`*` is required, `?` is optional). With `--verbose`, each tool shows a table
with one parameter per line (name, type, required, description), and nested
object properties are indented.

Before `tools`, the dump shows two more sections. `headers` gives the final
HTTP request headers (names lowercase and sorted). `body` gives the other
fields of the wire body, for example `tool_choice`, `temperature`,
`metadata` or `context_management`. Core masks each secret before the CLI
gets it (`Bearer …abcd`, `<redacted:N chars>`). The REPL draws a masked
value dim and italic. The default form gives one aligned `key value` row per
entry. With `--verbose`, the values are full, and an object value shows as
indented JSON behind a `┆` gutter.

Use network debug capture when you want raw request and response files:

```sh
MINIMAL_AGENT_NET_DBG=1 bun run src/index.ts
```

Captures are written under `~/.minimal-agent/net-dbg/` (or `$MINIMAL_AGENT_HOME/net-dbg/`
when the home is relocated), one file per request and response, for diffing
against real traffic.

Prompt cache behavior is documented in core, in `src/agent/cache.ts` and `src/cache/cache-ttl.ts`. The short
version: tools, system blocks, and the rolling conversation tail are arranged so
a provider's prefix cache can pay off across turns in one process.

## Standalone binary

Build one `minimal-agent` executable with Bun's `--compile`:

```sh
bun run compile:dev          # core from ../minimal-agent-core (working tree, uncommitted edits included)
bun run compile:release      # core from the commit pinned in package.json
bun run compile:release:all  # release build for all 7 targets in scripts/release/targets.ts (darwin targets: Mac with Xcode or CLT)
```

From the monorepo root, use `bun run cli:compile:dev` or
`bun run cli:compile:release`. The output is `dist/minimal-agent` (a
cross target gets a suffix, for example `dist/minimal-agent-linux-x64`).
Both modes need the core checkout at `../minimal-agent-core` and the
plugins checkout at `../minimal-agent-plugins`, so build in the monorepo. A
release build reads the pinned core commit, and the plugins commit that is
checked out, with `git archive`: uncommitted edits in core or plugins do not
go into a release. A release build stops when this repo has uncommitted
tracked changes.

A darwin target also embeds the computer-use helper of
`ma-computer-use-plugin`. The build compiles it with `xcrun swiftc`, so the
darwin targets need a Mac with Xcode or the Command Line Tools. The Linux
targets need nothing new. So `compile:release:all` builds all 7 targets only
on a Mac: on Linux, or on a Mac with no swiftc, the release stops at the
first darwin target. A dev build with no toolchain prints a warning and
embeds no helper. `MA_COMPILE_NO_HELPER=1` skips the helper in a dev build
(no swiftc run). A release ignores it. On a Mac with no WindowServer the
helper cannot be tested, so the build stops and names this cause: use that
variable for a dev build, and a Mac with a desktop session for a release. The build info of a binary with a
helper gets `helperSelftest`: `passed`, or `skipped: <reason>` when the build
host cannot run the helper arch (for example darwin-x64 on arm64 with no
Rosetta).

Options go after the script name, for example
`bun run compile:dev -- --outfile /path/to/minimal-agent`:

- `--target <target>`: cross-compile. A target id (`linux-x64-musl`) or its
  Bun name (`bun-linux-x64-musl`).
- `--all`: build every release target (release only).
- `--outfile <path>`: output path (one target only).
- `--bytecode`, `--no-bytecode`: off for dev, on for release by default.
- `--no-smoke`: skip the smoke run and the end-to-end checks.

Each native build is smoke-tested (`--help` and `plugins`), then checked by
`scripts/compile-e2e.sh`. Only a build that passes replaces the file at the
output path. A build for another target (`--target`, or the other targets of
`--all`) skips these checks, because this machine cannot run that binary. The
binary does not read `bunfig.toml` or `.env` from its cwd.

Run the end-to-end checks by hand on any binary:

```sh
scripts/compile-e2e.sh [BINARY]   # default: dist/minimal-agent
```

It copies the binary to a temp dir outside the repo and runs it with a
fresh HOME. It checks `--help` (the command map and the `package.json`
version), `plugins` with a disk plugin that imports core, a hostile
`bunfig.toml` and `.env` in the cwd, `-p` with no credentials, and the REPL
in tmux (skipped without tmux). It also checks that the built-in plugins
load with an empty HOME, that a user copy of a plugin id wins, and that the
binary can start itself as a background job and as a sub-agent with no `bun`
on the PATH. Exit 0 means all checks passed, 1 means a check failed, and 2
means bad usage or environment.

## Scripts and docs

- `scripts/compile.ts`, `scripts/compile-e2e.sh`: the standalone binary
  build and its end-to-end checks (see above).
- `scripts/install.sh`: installs a released binary (see "Releases").
- `scripts/release/`: the release targets, packaging, and macOS signing that
  the release workflow uses.
- `scripts/test-all-models.sh`, `scripts/test-one-model.sh`: send one prompt
  to each model through the CLI bin and check the reply. Set `INSPECTOR` to
  capture network traffic.
- `scripts/stream-markdown.ts`: replay a Markdown file in random chunks, to
  test terminal Markdown rendering against a stream that looks real.
- `docs/tui/`: terminal renderer architecture, one file per layer.

## Quality gate

```sh
bun run check
```

The gate runs TypeScript, oxlint, Biome format and import checks, then the
architecture preflight (it checks the Node version) and the Bun tests. See
[`AGENTS.md`](AGENTS.md) for the boundary and dependency rules.

The CI of this repo checks only the commit messages. It cannot install the
private git dependencies. The full gate runs in the monorepo CI, on the
commit that the monorepo records for this repo.

## Commits

Commit subjects follow Conventional Commits. The Husky `commit-msg` hook runs Commitlint and, during minimal-agent sessions, checks the required session-local `Co-authored-by` audit trailer. `bun install` sets up the hook, but not when lifecycle scripts are off on your machine (`ignore-scripts` in `~/.npmrc`). Run `bun run hooks` at the monorepo root once after a clone: it sets up the hook in every repo.

## Releases

The release workflow builds the standalone binary for every macOS and Linux target and publishes it on the GitHub Releases of this repo. The repo is private, so a download needs a GitHub token.

- **Stable:** push an annotated `v<version>` tag that exactly matches `package.json`.
- **Nightly:** a daily run makes a pre-release tagged `v<version>-nightly.<UTC stamp>`. It skips a day when the cli, core and plugins commits did not change. The newest 7 nightlies are kept.

The workflow does not run the package gate. A build takes `main` of this repo, the core commit that `package.json` pins, and the newest `main` of the plugins repo. So a nightly can hold commits that the monorepo CI did not gate yet. Each native build does run the smoke run and the end-to-end checks of the binary. This repo is not published to a package registry.

Install a released binary with `scripts/install.sh` (`--channel stable|nightly`, `--version <x.y.z|tag>`, `--dir <dir>`). The header of that file has the full command. Update an installed binary in place with `minimal-agent update` (`--check`, `--channel nightly`, `--to <version>`, `--rollback`). Both read the token from `MINIMAL_AGENT_GITHUB_TOKEN`, then `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

## License

Proprietary. All rights reserved. See [LICENSE](LICENSE).
