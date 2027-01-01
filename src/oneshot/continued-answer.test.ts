/**
 * The final text of an answer that came in more than one piece. Core sends a
 * `max_tokens_continuing` or `stream_interrupted_continuing` notice, then
 * starts a new round. The pieces make one answer, in the `result` line and in
 * the Open Responses output.
 *
 * @module oneshot/continued-answer.test
 */

import { describe, expect, it } from "bun:test"
import type { AgentEvent } from "@minimal-agent/core/sdk/events"
import { type OrOutputOptions, OrOutputWriter } from "./or-output.ts"
import {
  accumulateResultEvent,
  buildResultLine,
  checkFinalAnswer,
  checkResultOutput,
  createResultAccumulator,
  resultText,
} from "./result-line.ts"

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
}

const start = (turn: number): AgentEvent => ({ type: "turn_started", turn })
const text = (turn: number, value: string): AgentEvent[] => [
  { type: "block_started", itemType: "text", id: `${turn}:text` },
  { type: "text_delta", id: `${turn}:text`, text: value },
  { type: "item_completed", itemType: "text", id: `${turn}:0`, text: value },
]
const tool = (turn: number): AgentEvent => ({
  type: "item_completed",
  itemType: "tool_use",
  id: `call_${turn}`,
  text: "Read",
})
const end = (turn: number, stopReason: "end_turn" | "tool_use"): AgentEvent => ({
  type: "turn_completed",
  turn,
  stopReason,
  usage: { inputTokens: 1, outputTokens: 1 },
})
const capped = (attempt = 1): AgentEvent => ({
  type: "notice",
  notice: { kind: "max_tokens_continuing", severity: "warn", attempt, cap: 5 },
})
/** The same notice, for a reply that ended inside a tool call. */
const cappedInTool: AgentEvent = {
  type: "notice",
  notice: {
    kind: "max_tokens_continuing",
    severity: "warn",
    attempt: 1,
    cap: 5,
    droppedToolCall: true,
  },
}
const cut: AgentEvent = {
  type: "notice",
  notice: { kind: "stream_interrupted_continuing", severity: "warn", attempt: 1, cap: 1 },
}
const cutInTool: AgentEvent = {
  type: "notice",
  notice: {
    kind: "stream_interrupted_continuing",
    severity: "warn",
    attempt: 1,
    cap: 1,
    droppedToolCall: true,
  },
}
const finished: AgentEvent = { type: "run_finished", outcome: "completed" }

/** The text of the `result` line. */
function lineText(events: readonly AgentEvent[]): string {
  const acc = createResultAccumulator()
  for (const e of events) accumulateResultEvent(acc, e)
  return resultText(acc)
}

/** The final Open Responses text. With SSE, the deltas must add up to it. */
function orText(events: readonly AgentEvent[], opts: Partial<OrOutputOptions> = {}): string {
  let out = ""
  const writer = new OrOutputWriter(
    { stream: false, buffered: false, responseId: "resp_1", model: "m", ...opts },
    (chunk) => {
      out += chunk
    },
  )
  const acc = createResultAccumulator()
  writer.begin()
  for (const e of events) {
    accumulateResultEvent(acc, e)
    writer.event(e)
  }
  const final = writer.end({ acc }).output[0]?.content[0]?.text ?? ""
  if (opts.stream === true) {
    const deltas = out
      .split("\n\n")
      .filter((f) => f.startsWith("event: response.output_text.delta\n"))
      .map((f) => (JSON.parse(f.split("\ndata: ")[1] as string) as { delta: string }).delta)
    expect(deltas.join("")).toBe(final)
  }
  return final
}

const CONTINUED = [
  { name: "output limit", notice: capped() },
  { name: "cut stream", notice: cut },
].map(({ name, notice }) => ({
  name,
  events: [
    start(1),
    ...text(1, "one wo"),
    notice,
    start(2),
    ...text(2, "rd"),
    end(2, "end_turn"),
    finished,
  ],
}))

const MANY = [
  start(1),
  ...text(1, "a"),
  capped(1),
  start(2),
  ...text(2, "b"),
  capped(2),
  start(3),
  ...text(3, "c"),
  cut,
  start(4),
  ...text(4, "d"),
  end(4, "end_turn"),
  finished,
]

/** A tool round, then an answer in two pieces. */
const AFTER_TOOL = [
  start(1),
  ...text(1, "before"),
  tool(1),
  end(1, "tool_use"),
  start(2),
  ...text(2, "one "),
  capped(),
  start(3),
  ...text(3, "two"),
  end(3, "end_turn"),
  finished,
]

/** A continued reply that calls a tool (with no text), then the answer. */
const BEFORE_TOOL = [
  start(1),
  ...text(1, "old"),
  capped(),
  start(2),
  tool(2),
  end(2, "tool_use"),
  start(3),
  ...text(3, "answer"),
  end(3, "end_turn"),
  finished,
]

describe("continued answer: result line", () => {
  for (const { name, events } of CONTINUED) {
    it(`${name}: the text has both pieces`, () => {
      expect(lineText(events)).toBe("one word")
    })
  }

  it("more than one continuation: all pieces, in order", () => {
    expect(lineText(MANY)).toBe("abcd")
  })

  it("a continuation after a tool round: no text from before the tool", () => {
    expect(lineText(AFTER_TOOL)).toBe("one two")
  })

  it("a continued reply that calls a tool: the tool round clears each piece", () => {
    expect(lineText(BEFORE_TOOL)).toBe("answer")
  })

  it("a continuation with no text keeps the first piece", () => {
    const events = [start(1), ...text(1, "all"), cut, start(2), end(2, "end_turn"), finished]
    expect(lineText(events)).toBe("all")
  })

  it("control: a refused tool call is a new reply, not a next piece", () => {
    const events: AgentEvent[] = [
      start(1),
      ...text(1, "first"),
      end(1, "end_turn"),
      {
        type: "notice",
        notice: {
          kind: "tool_calls_not_run_continuing",
          severity: "warn",
          reason: "undeclared_parameter",
          attempt: 1,
          cap: 1,
        },
      },
      start(2),
      ...text(2, "second"),
      end(2, "end_turn"),
      finished,
    ]
    expect(lineText(events)).toBe("second")
  })

  it("the schema check gets the full text", () => {
    const events = [start(1), ...text(1, '{"answer":'), cut, start(2), ...text(2, '"ok"}')]
    expect(checkResultOutput(lineText(events), SCHEMA)).toMatchObject({
      ok: true,
      output: { answer: "ok" },
    })
  })
})

describe("continued answer: open-responses", () => {
  const modes = [
    { name: "one object", opts: {} },
    { name: "SSE", opts: { stream: true } },
    { name: "schema run", opts: { buffered: true } },
  ]
  for (const { name: mode, opts } of modes) {
    for (const { name, events } of CONTINUED) {
      it(`${mode}, ${name}: the pieces join with nothing between them`, () => {
        expect(orText(events, opts)).toBe("one word")
      })
    }

    it(`${mode}: more than one continuation`, () => {
      expect(orText(MANY, opts)).toBe("abcd")
    })
  }

  it("SSE from a provider with no deltas: the first piece is not lost", () => {
    const events = MANY.filter((e) => e.type !== "text_delta")
    expect(orText(events, { stream: true })).toBe("abcd")
  })

  it("control: a tool round still starts a new text block", () => {
    for (const stream of [false, true]) {
      expect(orText(AFTER_TOOL, { stream })).toBe("before\n\none two")
      expect(orText(BEFORE_TOOL, { stream })).toBe("old\n\nanswer")
    }
  })
})

describe("a reply that ended inside a tool call", () => {
  for (const [name, notice] of [
    ["output limit", cappedInTool],
    ["cut stream", cutInTool],
  ] as const) {
    const dropped = [start(1), ...text(1, "I will read."), notice, start(2)]

    it(`${name}: its text is not a piece of the answer`, () => {
      const events = [...dropped, ...text(2, "FINAL"), end(2, "end_turn"), finished]
      expect(lineText(events)).toBe("FINAL")
      expect(orText(events, { buffered: true })).toBe("FINAL")
      // With no schema, all text of the run is in the message: a blank line, as after a tool.
      expect(orText(events)).toBe("I will read.\n\nFINAL")
      expect(orText(events, { stream: true })).toBe("I will read.\n\nFINAL")
      const noDeltas = events.filter((e) => e.type !== "text_delta" && e.type !== "block_started")
      expect(orText(noDeltas, { stream: true })).toBe("I will read.\n\nFINAL")
    })

    it(`${name}: the pieces before it go too, as with a complete tool call`, () => {
      const events = [
        start(1),
        ...text(1, "ONE "),
        capped(1),
        start(2),
        ...text(2, "LET ME READ."),
        notice,
        start(3),
        ...text(3, "FINAL"),
        end(3, "end_turn"),
        finished,
      ]
      expect(lineText(events)).toBe("FINAL")
      expect(orText(events)).toBe("ONE LET ME READ.\n\nFINAL")
      expect(orText(events, { stream: true })).toBe("ONE LET ME READ.\n\nFINAL")
    })

    for (const [second, next] of [
      ["output limit", capped(1)],
      ["cut stream", cut],
    ] as const) {
      it(`${name}, then ${second} in the answer: only the pieces of the answer`, () => {
        const events = [
          ...dropped,
          ...text(2, "PART ONE "),
          next,
          start(3),
          ...text(3, "PART TWO"),
          end(3, "end_turn"),
          finished,
        ]
        expect(lineText(events)).toBe("PART ONE PART TWO")
        expect(orText(events)).toBe("I will read.\n\nPART ONE PART TWO")
        expect(orText(events, { stream: true })).toBe("I will read.\n\nPART ONE PART TWO")
      })
    }
  }

  it("an older core gives no field: the text joins, with no error", () => {
    const events = [start(1), ...text(1, "I will read."), cut, start(2), ...text(2, "FINAL")]
    expect(lineText(events)).toBe("I will read.FINAL")
    expect(orText(events)).toBe("I will read.FINAL")
  })
})

describe("open-responses: a continuation is valid for the next round only", () => {
  const rounds = [
    {
      name: "a round with no text, then a new reply",
      events: [end(2, "end_turn"), start(3), ...text(3, "NEW REPLY"), end(3, "end_turn")],
      want: "ONE.\n\nNEW REPLY",
    },
    {
      // The aborted round has a start and no more events.
      name: "a round that a wrap-up ended, then the wrap-up reply",
      events: [start(3), ...text(3, "WRAP"), end(3, "end_turn")],
      want: "ONE.\n\nWRAP",
    },
  ]
  for (const { name, events, want } of rounds) {
    it(name, () => {
      const all = [start(1), ...text(1, "ONE."), capped(), start(2), ...events, finished]
      const noDeltas = all.filter((e) => e.type !== "text_delta" && e.type !== "block_started")
      expect(orText(all)).toBe(want)
      expect(orText(all, { stream: true })).toBe(want)
      expect(orText(noDeltas, { stream: true })).toBe(want)
    })
  }

  // Text, a tool call and text can come in one reply. The object and SSE agree.
  const mixed: { name: string; reply: AgentEvent[]; want: string }[] = [
    { name: "a tool call, then text", reply: [tool(2), ...text(2, "NEXT")], want: "ONE.\n\nNEXT" },
    { name: "a piece, then a tool call", reply: [...text(2, "TWO"), tool(2)], want: "ONE.TWO" },
    {
      name: "an empty text, a tool call, then text",
      reply: [...text(2, ""), tool(2), ...text(2, "NEXT")],
      want: "ONE.\n\nNEXT",
    },
    {
      name: "a piece, a tool call, then text",
      reply: [...text(2, "TWO"), tool(2), ...text(2, "NEXT")],
      want: "ONE.TWO\n\nNEXT",
    },
    {
      name: "a piece, then a second text block",
      reply: [...text(2, "TWO"), ...text(2, "NEXT")],
      want: "ONE.TWO\n\nNEXT",
    },
  ]
  for (const { name, reply, want } of mixed) {
    it(`one reply with ${name}`, () => {
      const all = [start(1), ...text(1, "ONE."), capped(), start(2), ...reply]
      all.push(end(2, "tool_use"), finished)
      const noDeltas = all.filter((e) => e.type !== "text_delta" && e.type !== "block_started")
      expect(orText(noDeltas)).toBe(want)
      expect(orText(noDeltas, { stream: true })).toBe(want)
    })
  }

  it("SSE with no deltas: the last piece of a capped run is not lost", () => {
    const all: AgentEvent[] = [
      start(1),
      ...text(1, "a"),
      capped(),
      start(2),
      ...text(2, "b"),
      { type: "notice", notice: { kind: "max_tokens_capped", severity: "warn", cap: 5 } },
      { type: "run_finished", outcome: "truncated" },
    ]
    const noDeltas = all.filter((e) => e.type !== "text_delta" && e.type !== "block_started")
    expect(orText(noDeltas, { stream: true })).toBe("ab")
  })
})

describe("schema check of a continued answer", () => {
  /** Check the answer in `pieces`, then read each output that a host gives. */
  function check(...pieces: string[]) {
    const acc = createResultAccumulator()
    pieces.forEach((piece, i) => {
      for (const e of [start(i + 1), ...text(i + 1, piece)]) accumulateResultEvent(acc, e)
      if (i < pieces.length - 1) accumulateResultEvent(acc, capped(i + 1))
    })
    accumulateResultEvent(acc, finished)
    const schema = checkFinalAnswer(acc, SCHEMA)
    const or = [false, true].map((stream) => {
      const opts = { stream, buffered: true, responseId: "resp_1", model: "m" }
      return new OrOutputWriter(opts, () => {}).end({ acc, schema }).output[0]?.content[0]?.text
    })
    return { schema, line: buildResultLine(acc, { durationMs: 1, schema }), or }
  }

  it("the joined text passes: it is the answer", () => {
    const { line, or } = check('{"answer":', '"ok"}')
    expect(line).toMatchObject({ text: '{"answer":"ok"}', output: { answer: "ok" } })
    expect(or).toEqual([line.text, line.text])
  })

  for (const first of ['{"answer":"lo', '{"answer":"old"}']) {
    it(`the model started again after ${first}: text and output are the last reply`, () => {
      const { line, or } = check(first, '{"answer":"ok"}')
      expect(line.text).toBe('{"answer":"ok"}')
      expect(line.output).toEqual(JSON.parse(line.text))
      expect("outputError" in line).toBe(false)
      expect(or).toEqual([line.text, line.text])
    })
  }

  it("the two fail: the joined text, and the error is about it", () => {
    const { schema, line, or } = check('{"answer":', "1}")
    expect(line.text).toBe('{"answer":1}')
    expect(schema).toEqual(checkResultOutput('{"answer":1}', SCHEMA))
    expect(line.outputError?.message).toContain("does not match schema")
    expect("output" in line).toBe(false)
    expect(or).toEqual([line.text, line.text])
  })
})
