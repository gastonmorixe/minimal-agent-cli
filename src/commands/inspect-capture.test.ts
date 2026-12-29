import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { readInspectCapture } from "./inspect-capture.ts"

const ts = 1700000000000
const messages = [{ role: "user", content: "private transcript" }]
const body = {
  model: "model",
  messages,
  system: "prompt",
  tools: [{ name: "Read", input_schema: { type: "object" } }],
}
let home: string
let previous: string | undefined

beforeEach(() => {
  previous = process.env.MINIMAL_AGENT_HOME
  mkdirSync("./tmp", { recursive: true })
  home = mkdtempSync(join(process.cwd(), "tmp/inspect-capture-"))
  process.env.MINIMAL_AGENT_HOME = home
})

afterEach(() => {
  if (previous === undefined) delete process.env.MINIMAL_AGENT_HOME
  else process.env.MINIMAL_AGENT_HOME = previous
  rmSync(home, { recursive: true, force: true })
})

function record(time: number, data: unknown, endpoint = "messages", dir = "a-minimal-agent-sid") {
  const folder = join(home, "net-dbg", dir)
  mkdirSync(folder, { recursive: true })
  const prefix = join(folder, `${time}-http2-attempt-001`)
  const meta = {
    timestamp: new Date(time).toISOString(),
    url: `https://example.test/v1/${endpoint}?beta=true`,
    method: "POST",
    headers: { authorization: "private header" },
  }
  writeFileSync(`${prefix}-01-req-meta.json`, JSON.stringify(meta))
  writeFileSync(`${prefix}-02-req-body.txt`, typeof data === "string" ? data : JSON.stringify(data))
}

function read(since = ts, until = ts, model?: string) {
  return readInspectCapture("sid", join(home, "sessions"), since, until, model)
}

test("selects the last matching conversation across recordings, with inclusive bounds", () => {
  expect(read()).toBeUndefined()
  record(ts - 1, { ...body, system: "old" }, "messages", "z-minimal-agent-sid")
  record(ts, body)
  record(ts + 1, { ...body, model: "other" })
  record(ts + 2, { ...body, tools: [] })
  record(ts + 3, body, "messages/count_tokens")
  record(ts + 4, body, "messages", "a-minimal-agent-other")
  record(ts + 5, { ...body, messages: [] })
  record(ts + 6, "{")
  record(ts + 7, body)
  expect(read(ts - 1, ts + 6, "model")?.ts).toBe(ts)
  expect(read(ts + 1, ts + 6, "model")).toBeUndefined()
  expect(read()?.ts).toBe(ts)
})

test("keeps only prompt blocks, cache markers and safe tool fields", () => {
  record(ts, {
    ...body,
    secret: "private",
    system: [
      { type: "text", text: "prompt", cache_control: { type: "ephemeral", extra: "private" } },
      { type: "image", text: "private" },
    ],
    tools: [
      {
        name: "Read",
        description: "Read a file",
        headers: { cookie: "private" },
        input_schema: {
          type: "object",
          properties: { path: { type: "string", default: "private", extra: "private" } },
          required: ["path"],
          apiKey: "private",
        },
      },
    ],
  })
  expect(read()).toEqual({
    ts,
    system: [{ type: "text", text: "prompt", cache_control: { type: "ephemeral" } }],
    tools: [
      {
        name: "Read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
  })
})

test("maps Responses instructions, including the leading Codex developer message", () => {
  const request = {
    model: "model",
    input: messages,
    instructions: "prompt",
    tools: [
      { type: "function", name: "Read", parameters: { type: "object" }, strict: true },
      { type: "web_search", name: "private" },
    ],
  }
  record(ts, request, "responses")
  const expected = { ts, system: [{ type: "text", text: "prompt" }], tools: body.tools } as const
  expect(read()).toEqual(expected)
  const first = { role: "developer", content: [{ type: "input_text", text: "prompt" }] }
  record(ts + 1, { ...request, instructions: undefined, input: [first, ...messages] }, "responses")
  expect(read(ts, ts + 1)).toEqual({ ...expected, ts: ts + 1 })
})

test("does not expose credentials in prompt or tool text", () => {
  record(ts, {
    ...body,
    system: "Authorization: Bearer private-key",
    tools: [{ ...body.tools[0], description: "api_key=private-key" }],
  })
  expect(JSON.stringify(read() ?? {})).not.toContain("private-key")
})
