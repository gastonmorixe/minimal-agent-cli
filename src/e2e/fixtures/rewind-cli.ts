/**
 * Starts the real CLI in a PTY for the rewind e2e tests: the real
 * `ma-history-edit-plugin`, the real core, a temp agent home, a saved session
 * with 4 prompts, and a local HTTP model that answers each prompt with
 * `reply to: <prompt>`.
 *
 * @module e2e/fixtures/rewind-cli
 */

import { randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

import { FakeTerminal } from "../../test-utils/fake-terminal.ts"
import { isolatedCliEnv } from "../../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT } from "../../test-utils/sibling-repo.ts"
import { waitFor } from "../../test-utils/wait-for.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..", "..")
const MODEL = "rewind-fixture"

/** The plugins of each run. The OpenAI plugin has the format that the local model speaks. */
export const REWIND_PLUGINS = [
  "ma-history-edit-plugin",
  "ma-slash-menu-plugin",
  "ma-sideband-plugin",
  "ma-llm-generic-endpoint-plugin",
  "ma-llm-openai-plugin",
] as const

/** The prompts of the saved session, oldest first. */
export const PROMPTS = ["first question", "second question", "third question", "fourth question"]

/**
 * The wait before an `Enter` that runs an act. The plugin (`GUARD_MS` of
 * `ma-history-edit-plugin`, 250 ms) ignores an `Enter` that runs an act or
 * answers a question when it comes too fast after the last `Enter`, after the
 * command, or after the first view of the list. So a reflex key never cuts.
 */
export const ACT_ENTER_WAIT_MS = 350

/** One record of a session file. */
export type SessionRecord = Record<string, unknown> & { kind: string }

/** The text of a content field: a string, or the text blocks. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block: { text?: unknown }) => (typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n")
}

const sse = (delta: object, finish: string | null = null): string => {
  const choices = [{ index: 0, delta, finish_reason: finish }]
  const chunk = { id: "c1", object: "chat.completion.chunk", created: 1, model: MODEL, choices }
  return `data: ${JSON.stringify(chunk)}\n\n`
}

/** A local model. A prompt with the word `slow` gets a start of a reply, and then no end. */
function startModel() {
  const requests: string[][] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(req) {
      // The model list is not a prompt.
      if (req.method !== "POST") {
        return Response.json({ object: "list", data: [{ id: MODEL, object: "model" }] })
      }
      const body = (await req.json().catch(() => ({}))) as {
        messages?: { role: string; content: unknown }[]
      }
      const users = (body.messages ?? []).filter((m) => m.role === "user")
      const texts = users.map((message) => textOf(message.content))
      requests.push(texts)
      const last = texts.at(-1) ?? ""
      const isSlow = last.includes("slow")
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const first = last.split("\n")[0] ?? ""
          const content = isSlow ? "still at work" : `reply to: ${first}`
          controller.enqueue(encoder.encode(sse({ role: "assistant", content })))
          // The stop of the turn closes the connection.
          if (isSlow) return
          controller.enqueue(encoder.encode(`${sse({}, "stop")}data: [DONE]\n\n`))
          controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/v1/chat/completions`, requests, server }
}

/** The records of the saved session: each prompt with its reply. */
function savedSession(sid: string, cwd: string): SessionRecord[] {
  const at = (minute: number): string => new Date(Date.UTC(2027, 0, 1, 15, minute)).toISOString()
  const meta = {
    kind: "meta",
    formatVersion: 1,
    sid,
    createdAt: at(0),
    model: MODEL,
    cwd,
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "t",
    provider: "generic-endpoint",
  }
  const turns = PROMPTS.flatMap((text, i) => [
    {
      kind: "user",
      ts: at(i * 2 + 1),
      id: `p${i + 1}`,
      content: [{ type: "text", text }],
      origin: { source: "user" },
    },
    {
      kind: "assistant",
      ts: at(i * 2 + 2),
      content: [{ type: "text", text: `old reply ${i + 1}` }],
      stopReason: "end_turn",
    },
  ])
  return [meta, ...turns]
}

/** A plugin with one command, which sends the prompt `/undo` as a schedule does it. */
function writeInjector(dir: string): void {
  mkdirSync(dir)
  const handler = { type: "module", path: "./cmd.ts", export: "default" }
  const commands = [{ name: "inject-undo", summary: "Send /undo as an injected prompt", handler }]
  const manifest = {
    id: "undo-injector",
    name: "undo-injector",
    version: "0.1.0",
    description: "A test plugin",
    permissions: ["hooks:prompt.inject"],
    headless: { commands },
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest))
  writeFileSync(
    join(dir, "cmd.ts"),
    `export default (ctx) => {
  ctx.emit("prompt.inject", { text: "/undo", source: "test" })
  return { kind: "none" }
}
`,
  )
}

/** One agent home with a session and a model. More than one CLI can run on it. */
export class RewindWorld {
  readonly sid: string = randomUUID()
  private readonly iso = isolatedCliEnv({
    base: { LANG: "en_US.UTF-8", TERM: "xterm-256color", PATH: process.env.PATH },
    prefix: "ma-rewind-e2e-",
  })
  private readonly model = startModel()
  private readonly project = join(this.iso.home, "project")
  private readonly plugins = join(this.iso.home, "plugins")
  readonly sessions = join(this.iso.agentHome, "sessions")
  private readonly runs: RewindCli[] = []

  constructor() {
    for (const dir of [this.project, this.plugins, this.sessions]) {
      mkdirSync(dir, { recursive: true })
    }
    for (const name of REWIND_PLUGINS) {
      symlinkSync(join(SIBLING_REPO_ROOT, name), join(this.plugins, name))
    }
    const texts = "ma-text-stub-fixture-plugin"
    symlinkSync(join(CLI_ROOT, "src/startup/fixtures/plugins", texts), join(this.plugins, texts))
    writeInjector(join(this.plugins, "undo-injector"))
    const cwd = realpathSync(this.project)
    const records = savedSession(this.sid, cwd)
    const lines = records.map((record) => JSON.stringify(record))
    writeFileSync(this.path(), `${lines.join("\n")}\n`)
    // Each saved session has a line in the index. A resume finds the id there.
    const row = { sid: this.sid, createdAt: "2027-01-01T15:00:00.000Z", cwd, model: MODEL }
    writeFileSync(join(this.sessions, "index.jsonl"), `${JSON.stringify(row)}\n`)
  }

  /** The user texts of each model request, oldest first. */
  get requests(): string[][] {
    return this.model.requests
  }

  private path(sid = this.sid): string {
    return join(this.sessions, `${sid}.jsonl`)
  }

  /** The raw text of a session file. */
  raw(sid?: string): string {
    return readFileSync(this.path(sid), "utf8")
  }

  records(sid?: string): SessionRecord[] {
    return this.raw(sid)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SessionRecord)
  }

  /** The first line of each prompt in a session file. */
  prompts(sid?: string): string[] {
    return this.records(sid)
      .filter((record) => record.kind === "user")
      .map((record) => textOf(record.content).split("\n")[0] ?? "")
  }

  /** The saved copies, oldest first. */
  copies(): string[] {
    return readdirSync(this.sessions)
      .filter((name) => name.startsWith(`${this.sid}-backup-`))
      .map((name) => name.replace(".jsonl", ""))
      .sort()
  }

  /** The lines of the list of removed chats. */
  removed(): Record<string, unknown>[] {
    const path = join(this.sessions, `${this.sid}.removed.jsonl`)
    if (!existsSync(path)) return []
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean)
    return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  /** Start the CLI on the saved session, in place, and wait for the prompt. */
  async start(wish: "1" | "0" = "1"): Promise<RewindCli> {
    const env = {
      ...this.iso.env,
      MINIMAL_AGENT_REWIND_UX: wish,
      MINIMAL_AGENT_PLUGIN_SIBLINGS: this.plugins,
      MINIMAL_AGENT_PROVIDER: "generic-endpoint",
      MINIMAL_AGENT_MODEL: MODEL,
      MINIMAL_AGENT_ENDPOINT: this.model.url,
      MINIMAL_AGENT_FORMAT: "openai-chat-completions",
      MINIMAL_AGENT_AUTH_TYPE: "none",
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_NO_SYNC: "1",
      MINIMAL_AGENT_NERD_GLYPH_CELLS: "1",
    }
    const cli = new RewindCli(env, this.project, this.sid)
    this.runs.push(cli)
    await cli.until("the prompt", () => cli.editor() === "")
    return cli
  }

  async stop(): Promise<void> {
    await Promise.all(this.runs.map((run) => run.kill()))
    await this.model.server.stop(true)
    this.iso.cleanup()
  }
}

/** One CLI process with its screen and its keys. */
export class RewindCli {
  private readonly screen = new FakeTerminal({ cols: 120, rows: 40 })
  private readonly proc: Bun.Subprocess

  constructor(env: Record<string, string | undefined>, cwd: string, sid: string) {
    const entry = join(CLI_ROOT, "src", "index.ts")
    const args = ["--skip-quota", "--formatter", "cat", "--resume-same-sid", sid]
    const decoder = new TextDecoder()
    this.proc = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
      cwd,
      env,
      terminal: {
        cols: 120,
        rows: 40,
        data: (_terminal, data) => this.screen.feed(decoder.decode(data, { stream: true })),
      },
    })
  }

  /** The screen and the text above it. */
  text(): string {
    return this.screen.fullText()
  }

  /** The rows on the screen now. */
  rows(): string[] {
    return this.screen.screen()
  }

  /** The text in the editor, or null with no editor on the screen. */
  editor(): string | null {
    const row = this.rows().findLast((line) => line.startsWith("❯"))
    return row === undefined ? null : row.slice(1).trim()
  }

  until(what: string, probe: () => boolean): Promise<true> {
    return waitFor(probe, {
      timeoutMs: 20_000,
      intervalMs: 10,
      what,
      onTimeout: () => `exit: ${this.proc.exitCode}\nscreen:\n${this.rows().join("\n")}`,
    })
  }

  /** Wait until a row on the screen has the text. */
  sees(text: string): Promise<true> {
    return this.until(`"${text}" on the screen`, () =>
      this.rows().some((row) => row.includes(text)),
    )
  }

  /** Wait until the screen or the text above it has the text. */
  printed(text: string): Promise<true> {
    return this.until(`"${text}" in the output`, () => this.text().includes(text))
  }

  key(bytes: string): void {
    this.proc.terminal?.write(bytes)
  }

  /** Press the `Enter` that runs an act, after {@link ACT_ENTER_WAIT_MS}. */
  async act(): Promise<void> {
    await Bun.sleep(ACT_ENTER_WAIT_MS)
    this.key("\r")
  }

  /** Type a text and wait until the editor ends with it. */
  async type(text: string): Promise<void> {
    this.key(text)
    await this.until(`the typed text "${text}"`, () => this.editor()?.endsWith(text) === true)
  }

  /** Type a prompt and send it. */
  async send(text: string): Promise<void> {
    await this.type(text)
    this.key("\r")
  }

  /** `Esc Esc`, and wait for the list. The panel ignores an `Esc` in its first 250 ms. */
  async openList(): Promise<void> {
    this.key("\x1b")
    await Bun.sleep(100)
    this.key("\x1b")
    await this.sees("Enter edit · Esc close")
    await Bun.sleep(300)
  }

  /** Ctrl+C two times, and wait for the exit. */
  async quit(): Promise<number | null> {
    this.key("\x03")
    await this.sees("Quit?")
    await Bun.sleep(600)
    this.key("\x03")
    await this.until("the end of the process", () => this.proc.exitCode !== null)
    return this.proc.exitCode
  }

  async kill(): Promise<void> {
    if (this.proc.exitCode === null) this.proc.kill("SIGKILL")
    await this.proc.exited
    this.proc.terminal?.close()
  }
}
