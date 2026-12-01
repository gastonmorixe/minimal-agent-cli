/**
 * Tests for the background job events in the non-interactive routes
 * (background promotion design 7.7 and 11.3, phase 1b).
 *
 * The six kinds are `tool_call_promoted`, `job_settled`, `job_pending`,
 * `job_delivered`, `job_hold` and `job_wait`. The tests use fake events and a
 * fake session: no provider and no job service run here.
 *
 * - text (`-p`): a plain stderr line per job event. Stdout stays the answer.
 * - stream-json: every kind goes through as one JSON line with the envelope.
 * - json (legacy): none of them.
 * - a run with no job event writes the same bytes as before.
 *
 * @module print-mode.jobs.test
 */

import { beforeEach, describe, expect, it } from "bun:test"
import { createRuntime, type Session } from "@minimal-agent/core"
import type { AuthResult } from "@minimal-agent/core/host/auth"
import {
  type AgentEvent,
  BACKGROUND_EVENT_KINDS,
  LEGACY_EVENT_KINDS,
  STREAM_JSON_EVENT_KINDS,
} from "@minimal-agent/core/sdk/events"
import type { ToolExecResult, ToolExecutor, ToolRegistry } from "@minimal-agent/core/sdk/ports"
import {
  backgroundLineWriter,
  JOB_WAIT_LINE_EVERY_MS,
  renderEvent,
  renderHumanProgressLine,
} from "./print-mode.ts"
import { PrintOutput } from "./print-output.ts"
import type { ReplAgentLike } from "./repl.ts"
import { runNonInteractivePrompt } from "./startup/run-non-interactive.ts"
import { resetStreamJsonWriterForTests } from "./startup/stream-json-writer.ts"
import type { TestSendResult as StreamedResponse } from "./test-utils/transport-types.ts"

beforeEach(() => resetStreamJsonWriterForTests())

const PROMOTED: AgentEvent = {
  type: "tool_call_promoted",
  id: "call-1",
  tool: "Bash",
  jobId: "j7",
  trigger: "user",
}
const SETTLED: AgentEvent = {
  type: "job_settled",
  jobId: "j7",
  callId: "call-1",
  tool: "Bash",
  title: "npm test",
  status: "failed",
  exitCode: 1,
  durationMs: 93_000,
}
const PENDING: AgentEvent = { type: "job_pending", jobIds: ["j7"] }
const DELIVERED: AgentEvent = {
  type: "job_delivered",
  items: [
    {
      jobId: "j7",
      callId: "call-1",
      tool: "Bash",
      title: "npm test",
      status: "failed",
      exitCode: 1,
      durationMs: 93_000,
      text: "<job-result>exit 1</job-result>",
      fitted: false,
    },
    {
      jobId: "j8",
      tool: "Bash",
      title: "make",
      status: "done",
      durationMs: 1_000,
      text: "ok",
      fitted: true,
    },
  ],
}
const HOLD: AgentEvent = { type: "job_hold", held: 2 }
const WAIT: AgentEvent = { type: "job_wait", running: ["j3", "j4"], waitedMs: 0, ts: 1000 }

const ALL_JOB_EVENTS: readonly AgentEvent[] = [PROMOTED, SETTLED, PENDING, DELIVERED, HOLD, WAIT]

const TURN_STARTED: AgentEvent = { type: "turn_started", turn: 0 }
const TOOL_RESULT: AgentEvent = { type: "tool_result", id: "t1", name: "Bash", isError: false }

describe("the job kinds in the core lists", () => {
  it("the fixtures cover every background kind", () => {
    expect(ALL_JOB_EVENTS.map((e) => e.type).sort()).toEqual([...BACKGROUND_EVENT_KINDS].sort())
  })

  it("stream-json keeps every job kind, the json route keeps none", () => {
    for (const kind of BACKGROUND_EVENT_KINDS) {
      expect(STREAM_JSON_EVENT_KINDS).toContain(kind)
      expect(LEGACY_EVENT_KINDS).not.toContain(kind)
    }
  })
})

describe("renderHumanProgressLine: job events", () => {
  it("tool_call_promoted names the tool, the job and who asked", () => {
    expect(renderHumanProgressLine(PROMOTED)).toBe("· Bash moved to the background as j7 (user)")
  })

  it("job_settled gives status, title, exit code and duration", () => {
    expect(renderHumanProgressLine(SETTLED)).toBe("· job j7 failed: npm test (exit 1, 1m33s)")
  })

  it("job_settled leaves out a missing exit code and folds a multi-line title", () => {
    const line = renderHumanProgressLine({
      ...(SETTLED as Extract<AgentEvent, { type: "job_settled" }>),
      exitCode: undefined,
      status: "done",
      title: "npm\n  test",
      durationMs: 4_000,
    })
    expect(line).toBe("· job j7 done: npm test (4s)")
  })

  it("job_delivered lists each item and marks a cut result", () => {
    expect(renderHumanProgressLine(DELIVERED)).toBe(
      "· job results to the model: j7 failed, j8 done (cut)",
    )
  })

  it("job_wait names the running jobs and the time waited", () => {
    expect(renderHumanProgressLine({ ...WAIT, waitedMs: 125_000 } as AgentEvent)).toBe(
      "· waiting for j3, j4 (2m05s). Ctrl+C ends the wait.",
    )
  })

  it("job_pending and job_hold give no line", () => {
    expect(renderHumanProgressLine(PENDING)).toBe("")
    expect(renderHumanProgressLine(HOLD)).toBe("")
  })

  it("the json mode of renderEvent is the JSONL line for each kind", () => {
    for (const event of ALL_JOB_EVENTS) {
      const line = renderEvent(event, "json")
      expect(line.endsWith("\n")).toBe(true)
      expect(JSON.parse(line)).toEqual(event)
    }
  })

  it("PrintOutput: human mode puts the lines on stderr, json mode on stdout", () => {
    const sink = () => {
      const chunks: string[] = []
      return { write: (s: string) => chunks.push(s), text: () => chunks.join("") }
    }
    const out = sink()
    const err = sink()
    const human = new PrintOutput({ mode: "human" }, { stdout: out, stderr: err })
    for (const event of ALL_JOB_EVENTS) human.emit(event)
    expect(out.text()).toBe("")
    expect(err.text().split("\n").filter(Boolean)).toEqual([
      "· Bash moved to the background as j7 (user)",
      "· job j7 failed: npm test (exit 1, 1m33s)",
      "· job results to the model: j7 failed, j8 done (cut)",
      "· waiting for j3, j4 (0s). Ctrl+C ends the wait.",
    ])
    const out2 = sink()
    const err2 = sink()
    const json = new PrintOutput({ mode: "json" }, { stdout: out2, stderr: err2 })
    for (const event of ALL_JOB_EVENTS) json.emit(event)
    expect(err2.text()).toBe("")
    const kinds = out2
      .text()
      .split("\n")
      .filter(Boolean)
      .map((l) => (JSON.parse(l) as { type: string }).type)
    expect(kinds).toEqual(ALL_JOB_EVENTS.map((e) => e.type))
  })
})

describe("backgroundLineWriter (the text route hook)", () => {
  it("writes a line for promoted, settled and delivered, none for the others", () => {
    const lines: string[] = []
    const onEvent = backgroundLineWriter((l) => lines.push(l))
    for (const event of [TURN_STARTED, TOOL_RESULT, ...ALL_JOB_EVENTS]) onEvent(event)
    expect(lines).toEqual([
      "· Bash moved to the background as j7 (user)",
      "· job j7 failed: npm test (exit 1, 1m33s)",
      "· job results to the model: j7 failed, j8 done (cut)",
      "· waiting for j3, j4 (0s). Ctrl+C ends the wait.",
    ])
  })

  it("job_wait: a line at the start, then one per 10 minutes", () => {
    const lines: string[] = []
    const onEvent = backgroundLineWriter((l) => lines.push(l))
    const waitAt = (waitedMs: number): AgentEvent => ({
      type: "job_wait",
      running: ["j3"],
      waitedMs,
      ts: waitedMs,
    })
    // Core sends one event per minute.
    for (let min = 0; min <= 25; min++) onEvent(waitAt(min * 60_000))
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain("(0s)")
    expect(lines[1]).toContain("(10m)")
    expect(lines[2]).toContain("(20m)")
    expect(JOB_WAIT_LINE_EVERY_MS).toBe(600_000)
  })

  it("job_wait: a new wait (waitedMs goes back) writes its start line again", () => {
    const lines: string[] = []
    const onEvent = backgroundLineWriter((l) => lines.push(l))
    const waitAt = (waitedMs: number): AgentEvent => ({
      type: "job_wait",
      running: ["j3"],
      waitedMs,
      ts: waitedMs,
    })
    onEvent(waitAt(0))
    onEvent(waitAt(60_000))
    onEvent(waitAt(0))
    expect(lines).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------
// The routes of runNonInteractivePrompt
// ---------------------------------------------------------------------------

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const REGISTRY: ToolRegistry = { list: () => [] }

class StubExecutor implements ToolExecutor {
  async execute(): Promise<ToolExecResult> {
    return { content: "", isError: false }
  }
}

/** Run `fn` with `process.stdout.write` captured. Returns what was written. */
async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const orig = process.stdout.write.bind(process.stdout)
  let buf = ""
  ;(process.stdout as unknown as { write: (c: unknown) => boolean }).write = (c: unknown) => {
    buf += String(c)
    return true
  }
  try {
    await fn()
  } finally {
    ;(process.stdout as unknown as { write: typeof orig }).write = orig
  }
  return buf
}

/** A text-route agent. Its run yields `chunks` and sends `events` to `onEvent`. */
function textAgent(chunks: string[], events: readonly AgentEvent[]): ReplAgentLike {
  return {
    run(_prompt: string, opts?: { onEvent?: (e: AgentEvent, live: () => boolean) => void }) {
      return (async function* () {
        for (const event of events) opts?.onEvent?.(event, () => true)
        for (const c of chunks) yield c
        return {
          blocks: [{ type: "text" as const, text: chunks.join("") }],
          text: chunks.join(""),
          stopReason: "end_turn",
        } as StreamedResponse
      })()
    },
  } as unknown as ReplAgentLike
}

/** Run the text route and return what went to stdout and to stderr. */
async function runText(agent: ReplAgentLike): Promise<{ stdout: string; stderr: string }> {
  const err: string[] = []
  const stdout = await captureStdout(() =>
    runNonInteractivePrompt({
      agent,
      prompt: "go",
      formatterCmd: undefined,
      showHeader: false,
      wantJsonOutput: false,
      outputSchema: undefined,
      loader: null,
      cwd: process.cwd(),
      outputFormat: "text",
      stderr: (c) => err.push(c),
    }),
  )
  return { stdout, stderr: err.join("") }
}

describe("text route (-p)", () => {
  it("job events become stderr lines and stdout holds only the answer", async () => {
    const { stdout, stderr } = await runText(
      textAgent(["he", "llo"], [TURN_STARTED, PROMOTED, PENDING, SETTLED, HOLD, DELIVERED]),
    )
    expect(stdout).toBe("hello\n")
    expect(stderr).toBe(
      [
        "· Bash moved to the background as j7 (user)",
        "· job j7 failed: npm test (exit 1, 1m33s)",
        "· job results to the model: j7 failed, j8 done (cut)",
        "",
      ].join("\n"),
    )
  })

  it("a job_wait line goes out at the start and every 10 minutes after", async () => {
    const waits: AgentEvent[] = []
    for (let min = 0; min <= 11; min++) {
      waits.push({ type: "job_wait", running: ["j3"], waitedMs: min * 60_000, ts: min })
    }
    const { stderr } = await runText(textAgent(["x"], waits))
    expect(stderr.split("\n").filter(Boolean)).toHaveLength(2)
  })

  it("no job event: stdout and stderr are the same as before (byte for byte)", async () => {
    const withEvents = await runText(textAgent(["he", "llo"], [TURN_STARTED, TOOL_RESULT]))
    const bare = await runText(textAgent(["he", "llo"], []))
    expect(withEvents).toEqual(bare)
    expect(bare).toEqual({ stdout: "hello\n", stderr: "" })
  })
})

/** A fake session. Its `run` yields `events` as log entries, then ends. */
function fakeSession(events: readonly AgentEvent[]): Session {
  const entries = events.map((data, seq) => ({
    v: 1,
    ch: "event" as const,
    seq,
    ts: 1_000 + seq,
    sessionId: "sid-jobs",
    data,
  }))
  return {
    id: "sid-jobs",
    run() {
      const gen = (async function* () {
        for (const entry of entries) yield entry
      })()
      return Object.assign(gen, { result: Promise.resolve({ outcome: "completed" }) })
    },
  } as unknown as Session
}

/** Run an event route on a fake session. Returns the parsed stdout lines. */
async function runRoute(
  format: "json" | "stream-json",
  events: readonly AgentEvent[],
): Promise<Array<Record<string, unknown>>> {
  const out: string[] = []
  await runNonInteractivePrompt({
    agent: {
      run: () => {
        throw new Error("legacy-path agent.run must not be called on the event-stream route")
      },
    } as unknown as ReplAgentLike,
    prompt: "go",
    formatterCmd: undefined,
    showHeader: false,
    wantJsonOutput: false,
    outputSchema: undefined,
    loader: null,
    cwd: process.cwd(),
    outputFormat: format,
    openEventStreamSession: () => Promise.resolve(fakeSession(events)),
    stdout: (s) => out.push(s),
    stderr: () => {},
    exit: (() => {}) as unknown as (code: number) => never,
  })
  return out
    .join("")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

describe("stream-json route", () => {
  it("every job kind is one line with the envelope, in order", async () => {
    const lines = await runRoute("stream-json", [TURN_STARTED, ...ALL_JOB_EVENTS])
    const jobLines = lines.filter((l) => BACKGROUND_EVENT_KINDS.includes(l.type as never))
    expect(jobLines.map((l) => l.type)).toEqual(ALL_JOB_EVENTS.map((e) => e.type))
    for (const [i, line] of jobLines.entries()) {
      const event = ALL_JOB_EVENTS[i] as AgentEvent
      // The envelope owns `ts` (the log time of the entry), so compare without it.
      const { ts: _ts, ...fields } = event as unknown as Record<string, unknown>
      expect(line).toMatchObject(fields)
      expect(line.sessionId).toBe("sid-jobs")
      expect(typeof line.seq).toBe("number")
      expect(typeof line.ts).toBe("number")
    }
    // The seq of the job lines runs with no gap.
    const seqs = lines.map((l) => l.seq as number)
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i))
  })

  it("job_wait: the line has the envelope ts (epoch ms), the fields of the event, and no gap", async () => {
    const lines = await runRoute("stream-json", [WAIT])
    const wait = lines.find((l) => l.type === "job_wait")
    expect(wait).toMatchObject({ running: ["j3", "j4"], waitedMs: 0, sessionId: "sid-jobs" })
    expect(wait?.ts).toBe(1_000)
  })
})

describe("json route (legacy)", () => {
  it("writes none of the job kinds", async () => {
    const lines = await runRoute("json", [TURN_STARTED, ...ALL_JOB_EVENTS, TOOL_RESULT])
    expect(lines.map((l) => l.type)).toEqual(["turn_started", "tool_result", "result"])
    for (const kind of BACKGROUND_EVENT_KINDS) {
      expect(lines.some((l) => l.type === kind)).toBe(false)
    }
  })
})

describe("a real session with no job provider", () => {
  /** Open a real session that answers "hello". It has no background provider. */
  function realSession(): Session {
    const sendFn = async function* (): AsyncGenerator<string, StreamedResponse, undefined> {
      yield "hello"
      return {
        blocks: [{ type: "text" as const, text: "hello" }],
        text: "hello",
        stopReason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 1 },
      } as StreamedResponse
    }
    return createRuntime().openSession({
      auth: AUTH,
      model: "test-model",
      toolRegistry: REGISTRY,
      toolExecutor: new StubExecutor(),
      sendFn,
    })
  }

  for (const format of ["json", "stream-json"] as const) {
    it(`${format}: no job line, the same event kinds as before`, async () => {
      const out: string[] = []
      await runNonInteractivePrompt({
        agent: { run: () => undefined } as unknown as ReplAgentLike,
        prompt: "go",
        formatterCmd: undefined,
        showHeader: false,
        wantJsonOutput: false,
        outputSchema: undefined,
        loader: null,
        cwd: process.cwd(),
        outputFormat: format,
        openEventStreamSession: () => Promise.resolve(realSession()),
        stdout: (s) => out.push(s),
        stderr: () => {},
        exit: (() => {}) as unknown as (code: number) => never,
      })
      const types = out
        .join("")
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => (JSON.parse(l) as { type: string }).type)
      for (const kind of BACKGROUND_EVENT_KINDS) expect(types).not.toContain(kind)
      expect(types).toEqual(
        format === "json"
          ? ["turn_started", "item_started", "item_completed", "turn_completed", "result"]
          : [
              "turn_started",
              "text_delta",
              "item_started",
              "item_completed",
              "turn_completed",
              "run_finished",
              "result",
            ],
      )
    })
  }
})
