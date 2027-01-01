/**
 * An answer that the output limit or a cut stream splits, through the real CLI
 * process and a fake server. Each one-shot route must give the full answer,
 * and the lead of a sub-agent must read it from the stream-json output.
 *
 * The `openai-chat-delta` wire is the generic-endpoint format that reports a
 * body with no `finish_reason` as a cut stream.
 *
 * @module e2e/continued-answer.e2e.test
 */

import { afterAll, describe, expect, it } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import { importPluginModule } from "../plugins-ui/plugin-module.ts"
import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { SIBLING_REPO_ROOT, siblingPluginPresent } from "../test-utils/sibling-repo.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const HAVE_PLUGINS =
  siblingPluginPresent("ma-llm-generic-endpoint-plugin") &&
  siblingPluginPresent("ma-turn-recovery-plugin") &&
  siblingPluginPresent("ma-sub-agents-plugin")

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-continued-home-" })
const NOTE = join(ISO.home, "note.txt")
const SCHEMA = join(ISO.home, "schema.json")
writeFileSync(NOTE, "a note\n")
writeFileSync(
  SCHEMA,
  JSON.stringify({
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
  }),
)

/**
 * How a reply ends. `cut`: the body closes with no end. `error`: an error frame.
 * `lengthInTool`, `cutInTool`: the same ends, inside the arguments of a call.
 * `http400`: no stream. `hang`: the stream stays open, and the CLI gets SIGTERM.
 */
type End =
  | "stop"
  | "length"
  | "tool_calls"
  | "cut"
  | "error"
  | "lengthInTool"
  | "cutInTool"
  | "http400"
  | "hang"
type Reply = readonly [text: string, end: End]

let replies: Reply[] = []
let onHang = () => {}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    if (req.method !== "POST") return Response.json({ object: "list", data: [] })
    await req.text()
    const reply = replies.shift()
    if (reply === undefined || reply[1] === "http400") {
      return Response.json({ error: { message: "bad request" } }, { status: 400 })
    }
    const [content, how] = reply
    const inTool = how === "lengthInTool" || how === "cutInTool"
    const end = how === "lengthInTool" ? "length" : how === "cutInTool" ? "cut" : how
    const open = end === "cut" || end === "error" || end === "hang"
    const base = { id: "c1", object: "chat.completion.chunk", created: 1, model: "fake" }
    const chunk = (delta: object, finish_reason: string | null) => ({
      ...base,
      choices: [{ index: 0, delta, finish_reason }],
    })
    const frames: object[] = [chunk({ content }, null)]
    if (end === "tool_calls" || inTool) {
      const args = JSON.stringify({ file_path: NOTE })
      const fn = { name: "Read", arguments: inTool ? args.slice(0, 12) : args }
      const call = { index: 0, id: `call_${crypto.randomUUID()}`, type: "function", function: fn }
      frames.push(chunk({ tool_calls: [call] }, null))
    }
    if (end === "error") {
      frames.push({ error: { message: "Overloaded", type: "overloaded_error" } })
    } else if (!open) {
      frames.push({ ...chunk({}, end), usage: { prompt_tokens: 5, completion_tokens: 3 } })
    }
    const data = frames.map((f) => JSON.stringify(f))
    if (!open) data.push("[DONE]")
    const sse = data.map((d) => `data: ${d}\n\n`).join("")
    const headers = { "content-type": "text/event-stream" }
    if (end !== "hang") return new Response(sse, { headers })
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse))
        setTimeout(onHang, 500)
      },
    })
    return new Response(body, { headers })
  },
})

afterAll(() => {
  void server.stop(true)
  ISO.cleanup()
})

/** The format name of an open-responses request with `stream: true`. */
const OR_SSE = "open-responses SSE"

async function runCli(
  format: string,
  script: readonly Reply[],
  extra: string[] = [],
  env: Record<string, string> = {},
) {
  replies = [...script]
  const route =
    format === OR_SSE
      ? ["--input-format", "open-responses", "--output-format", "open-responses"]
      : ["--output-format", format, "--prompt", "go"]
  const args = ["--skip-quota", "--no-header", ...route]
  const p = Bun.spawn(["bun", "src/index.ts", ...args, ...extra], {
    cwd: CLI_ROOT,
    stdin: format === OR_SSE ? new Blob([JSON.stringify({ input: "go", stream: true })]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 80_000,
    env: {
      ...ISO.env,
      NODE_ENV: "test",
      MINIMAL_AGENT_PLUGIN_SIBLINGS: SIBLING_REPO_ROOT,
      MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
      MINIMAL_AGENT_ENDPOINT: `http://127.0.0.1:${server.port}/v1/chat/completions`,
      MINIMAL_AGENT_FORMAT: "openai-chat-delta",
      MINIMAL_AGENT_PROVIDER: "generic-endpoint",
      MINIMAL_AGENT_MODEL: "fake",
      ...env,
    },
  })
  onHang = () => p.kill("SIGTERM")
  const [exitCode, stdout] = await Promise.all([p.exited, new Response(p.stdout).text()])
  // Each scripted reply was used, and no more.
  expect(replies).toHaveLength(0)
  return { exitCode, stdout }
}

/** The last JSON value of an event route: the `result` line, or the OR response. */
function last(format: string, stdout: string): Record<string, unknown> {
  const line = stdout.trimEnd().split("\n").at(-1) as string
  if (format !== OR_SSE) return JSON.parse(line) as Record<string, unknown>
  return (JSON.parse(line.slice("data: ".length)) as { response: Record<string, unknown> }).response
}

/** The final text of an event route. */
function finalText(format: string, stdout: string): string | undefined {
  const value = last(format, stdout) as {
    text?: string
    output?: Array<{ content: Array<{ text: string }> }>
  }
  return format.startsWith("open-responses") ? value.output?.[0]?.content[0]?.text : value.text
}

/** What the lead of a sub-agent reads from stream-json output. */
async function leadText(stdout: string): Promise<string | undefined> {
  const plugin = join(SIBLING_REPO_ROOT, "ma-sub-agents-plugin")
  const lib = (await importPluginModule(join(plugin, "lib/stream.ts"), plugin)) as {
    parseStream: (text: string) => unknown
    streamFinalText: (state: unknown, maxChars?: number) => string | undefined
  }
  return lib.streamFinalText(lib.parseStream(stdout))
}

/** The output with no `result` line, as from a worker that died before it. */
const withoutResult = (stdout: string) =>
  stdout
    .split("\n")
    .filter((l) => !l.startsWith('{"type":"result"'))
    .join("\n")

const LIMIT: Reply[] = [
  ["PIECE-ONE ", "length"],
  ["PIECE-TWO", "stop"],
]
const CUT: Reply[] = [
  ["PIECE-ONE ", "cut"],
  ["PIECE-TWO", "stop"],
]

describe.skipIf(!HAVE_PLUGINS)("an answer in more than one piece (e2e)", () => {
  for (const format of ["text", "json", "stream-json", "open-responses"]) {
    for (const [name, script] of [
      ["output limit", LIMIT],
      ["cut stream", CUT],
    ] as const) {
      it(`${format}, ${name}: the full answer, exit 0`, async () => {
        const run = await runCli(format, script)
        if (format === "text") expect(run.stdout).toContain("PIECE-ONE PIECE-TWO")
        else expect(finalText(format, run.stdout)).toBe("PIECE-ONE PIECE-TWO")
        expect(run.exitCode).toBe(0)
      }, 90_000)
    }
  }

  it("json: a retry after an error leaves no thrown-away text in the answer", async () => {
    const run = await runCli("json", [
      ["PIECE-ONE ", "length"],
      ["THROWN-AWAY ", "error"],
      ["PIECE-TWO", "stop"],
    ])
    expect(finalText("json", run.stdout)).toBe("PIECE-ONE PIECE-TWO")
    expect(run.exitCode).toBe(0)
  }, 90_000)

  for (const format of ["json", "stream-json", "open-responses"]) {
    it(`${format}: the schema check gets the full answer`, async () => {
      const run = await runCli(
        format,
        [
          ['{"answer":', "length"],
          ['"ok"}', "stop"],
        ],
        ["--output-schema", SCHEMA],
      )
      expect(finalText(format, run.stdout)).toBe('{"answer":"ok"}')
      expect(run.exitCode).toBe(0)
    }, 90_000)
  }

  it("the lead of a sub-agent reads the full answer from stream-json", async () => {
    const run = await runCli("stream-json", [
      ["BEFORE-TOOL", "tool_calls"],
      ["ONE ", "length"],
      ["TWO ", "cut"],
      ["THREE", "stop"],
    ])
    expect(run.exitCode).toBe(0)
    expect(await leadText(run.stdout)).toBe("ONE TWO THREE")
    expect(await leadText(withoutResult(run.stdout))).toBe("ONE TWO THREE")
  }, 90_000)
})

const EVENT_FORMATS = ["json", "stream-json", "open-responses", OR_SSE]
const JSON_OK = '{"answer":"ok"}'

describe.skipIf(!HAVE_PLUGINS)("a reply that ended inside a tool call (e2e)", () => {
  for (const format of EVENT_FORMATS) {
    const isOr = format.startsWith("open-responses")
    /** open-responses holds all text of the run. The other routes hold the answer. */
    const want = (before: string, answer: string) => (isOr ? `${before}\n\n${answer}` : answer)

    for (const how of ["lengthInTool", "cutInTool"] as const) {
      it(`${format}, ${how}: its text is not in the answer`, async () => {
        const run = await runCli(format, [
          ["I will read.", how],
          ["FINAL", "stop"],
        ])
        expect(finalText(format, run.stdout)).toBe(want("I will read.", "FINAL"))
        expect(run.exitCode).toBe(0)
        if (format !== "stream-json") return
        expect(await leadText(run.stdout)).toBe("FINAL")
        expect(await leadText(withoutResult(run.stdout))).toBe("FINAL")
      }, 90_000)

      it(`${format}, ${how}, with a schema: the answer passes, exit 0`, async () => {
        const script: Reply[] = [
          ["I will read.", how],
          [JSON_OK, "stop"],
        ]
        const run = await runCli(format, script, ["--output-schema", SCHEMA])
        expect(finalText(format, run.stdout)).toBe(JSON_OK)
        expect(run.exitCode).toBe(0)
      }, 90_000)
    }

    it(`${format}: a piece, then a cut call: none of the two is in the answer`, async () => {
      const run = await runCli(format, [
        ["ONE ", "length"],
        ["LET ME READ.", "lengthInTool"],
        ["FINAL", "stop"],
      ])
      expect(finalText(format, run.stdout)).toBe(want("ONE LET ME READ.", "FINAL"))
      expect(run.exitCode).toBe(0)
    }, 90_000)

    for (const [first, second] of [
      ["lengthInTool", "length"],
      ["cutInTool", "length"],
      ["lengthInTool", "cut"],
    ] as const) {
      it(`${format}: ${first}, then ${second} in the answer: the full answer only`, async () => {
        const run = await runCli(format, [
          ["I will read.", first],
          ["PART ONE ", second],
          ["PART TWO", "stop"],
        ])
        expect(finalText(format, run.stdout)).toBe(want("I will read.", "PART ONE PART TWO"))
        expect(run.exitCode).toBe(0)
        if (format === "stream-json") {
          expect(await leadText(run.stdout)).toBe("PART ONE PART TWO")
        }
      }, 90_000)
    }

    it(`${format}: two cut streams in sequence end the run, exit 1`, async () => {
      const run = await runCli(format, [
        ["I will read.", "cutInTool"],
        ["PART ONE ", "cut"],
      ])
      expect(finalText(format, run.stdout)).toBe(want("I will read.", "PART ONE "))
      expect(run.exitCode).toBe(1)
    }, 90_000)

    it(`${format}: the model starts the JSON again: the last reply is the answer`, async () => {
      const script: Reply[] = [
        ['{"answer":"lo', "length"],
        [JSON_OK, "stop"],
      ]
      const run = await runCli(format, script, ["--output-schema", SCHEMA])
      expect(finalText(format, run.stdout)).toBe(JSON_OK)
      if (!isOr) expect(last(format, run.stdout).output).toEqual({ answer: "ok" })
      if (format === "stream-json") expect(await leadText(run.stdout)).toBe(JSON_OK)
      expect(run.exitCode).toBe(0)
    }, 90_000)
  }
})

describe.skipIf(!HAVE_PLUGINS)("a continued answer that does not end well (e2e)", () => {
  for (const format of ["json", "stream-json", "open-responses"]) {
    const isOr = format === "open-responses"

    it(`${format}: the continuation fails: the first piece stays, exit 1`, async () => {
      const run = await runCli(format, [
        ["ONE ", "length"],
        ["", "http400"],
      ])
      expect(finalText(format, run.stdout)).toBe("ONE ")
      expect(last(format, run.stdout)).toMatchObject(
        isOr ? { status: "failed" } : { outcome: "waiting" },
      )
      expect(run.exitCode).toBe(1)
    }, 90_000)

    it(`${format}: the max_tokens cap: all pieces, truncated, exit 0`, async () => {
      const pieces = ["a", "b", "c", "d", "e", "f"]
      const run = await runCli(
        format,
        pieces.map((p) => [p, "length"] as const),
      )
      expect(finalText(format, run.stdout)).toBe("abcdef")
      expect(last(format, run.stdout)).toMatchObject(
        isOr ? { status: "incomplete" } : { outcome: "truncated" },
      )
      expect(run.exitCode).toBe(0)
    }, 90_000)

    it(`${format}: SIGTERM in the continuation: the wrap-up reply is not a piece`, async () => {
      const script: Reply[] = [
        ["ONE ", "length"],
        ["PARTIAL", "hang"],
        ["WRAP", "stop"],
      ]
      const run = await runCli(format, script, [], { MINIMAL_AGENT_WRAP_UP_TOOLS: "Read" })
      expect(finalText(format, run.stdout)).toBe(isOr ? "ONE \n\nWRAP" : "WRAP")
      expect(run.exitCode).toBe(143)
    }, 90_000)
  }
})
