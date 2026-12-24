import { describe, expect, it } from "bun:test"

import { foldRecordsForDisplay } from "@minimal-agent/core/host/session-restore"
import type { SessionRecord } from "@minimal-agent/core/host-kit/session-store"

import { userTimestampsFromRecords } from "./session-replay.ts"

function ts(sec: number): string {
  return `2026-05-22T17:00:${String(sec).padStart(2, "0")}.000Z`
}

describe("userTimestampsFromRecords: user_rollback parity with foldRecordsForDisplay", () => {
  it("drops rolled-back plain user records after an assistant turn", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "first", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "text", text: "reply" }],
        stopReason: "end_turn",
      },
      { kind: "user", ts: ts(2), content: "unsent-1", id: "u2" },
      { kind: "user", ts: ts(3), content: "unsent-2", id: "u3" },
      { kind: "user_rollback", ts: ts(4), reason: "draft_replaced" },
      { kind: "user", ts: ts(5), content: "replacement", id: "u4" },
      {
        kind: "assistant",
        ts: ts(6),
        content: [{ type: "text", text: "done" }],
        stopReason: "end_turn",
      },
    ]

    const folded = foldRecordsForDisplay(records)
    const timestamps = userTimestampsFromRecords(records)

    expect(timestamps).toHaveLength(folded.length)
    expect(timestamps).toEqual([new Date(ts(0)), new Date(ts(1)), new Date(ts(5)), new Date(ts(6))])
  })

  it("keeps tool_result timestamp and drops trailing rolled-back plain user records", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "go", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "ls" } }],
        stopReason: "tool_use",
      },
      { kind: "tool_result", ts: ts(2), tool_use_id: "tu_1", content: "ok", isError: false },
      { kind: "user", ts: ts(3), content: "aborted follow-up", id: "u2" },
      { kind: "user_rollback", ts: ts(4), reason: "turn_aborted", ids: ["u2"] },
      { kind: "user", ts: ts(5), content: "retry", id: "u3" },
    ]

    const folded = foldRecordsForDisplay(records)
    const timestamps = userTimestampsFromRecords(records)

    expect(timestamps).toHaveLength(folded.length)
    expect(timestamps).toEqual([new Date(ts(0)), new Date(ts(1)), new Date(ts(2)), new Date(ts(5))])
  })

  it("a failed turn drops its prompt and its note, and keeps the queued text before it", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "go", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: {} }],
        stopReason: "tool_use",
      },
      { kind: "tool_result", ts: ts(2), tool_use_id: "tu_1", content: "ok", isError: false },
      { kind: "user", ts: ts(3), content: "queued", id: "u2" },
      { kind: "user", ts: ts(4), content: "failed", id: "u3" },
      { kind: "user", ts: ts(5), content: "runaway note", id: "u4" },
      { kind: "user_rollback", ts: ts(6), reason: "turn_error", ids: ["u3", "u4"] },
      { kind: "user", ts: ts(7), content: "retry", id: "u5" },
    ]
    const timestamps = userTimestampsFromRecords(records)
    expect(timestamps).toHaveLength(foldRecordsForDisplay(records).length)
    expect(timestamps).toEqual([0, 1, 2, 3, 7].map((s) => new Date(ts(s))))
  })

  it("keeps an answered prompt when a later round of the same turn fails", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "prompt", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: {} }],
        stopReason: "tool_use",
      },
      { kind: "tool_result", ts: ts(2), tool_use_id: "tu_1", content: "ok", isError: false },
      { kind: "user", ts: ts(3), content: "queued", id: "u2" },
      { kind: "user", ts: ts(4), content: "runaway note", id: "u3" },
      { kind: "user_rollback", ts: ts(5), reason: "turn_error", ids: ["u1", "u3"] },
      { kind: "user", ts: ts(6), content: "retry", id: "u4" },
    ]
    const timestamps = userTimestampsFromRecords(records)
    expect(timestamps).toHaveLength(foldRecordsForDisplay(records).length)
    expect(timestamps).toEqual([0, 1, 2, 3, 6].map((s) => new Date(ts(s))))
  })

  it("recomputes lastMessageIsToolUser after user_rollback so a later tool_result still merges", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "go", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [
          { type: "tool_use", id: "tu_1", name: "Bash", input: { command: "echo 1" } },
          { type: "tool_use", id: "tu_2", name: "Bash", input: { command: "echo 2" } },
        ],
        stopReason: "tool_use",
      },
      { kind: "tool_result", ts: ts(2), tool_use_id: "tu_1", content: "1", isError: false },
      { kind: "user", ts: ts(3), content: "stale", id: "u2" },
      { kind: "user_rollback", ts: ts(4), reason: "turn_error", ids: ["u2"] },
      { kind: "tool_result", ts: ts(5), tool_use_id: "tu_2", content: "2", isError: false },
    ]

    const folded = foldRecordsForDisplay(records)
    const timestamps = userTimestampsFromRecords(records)

    expect(timestamps).toHaveLength(folded.length)
    expect(timestamps).toEqual([new Date(ts(0)), new Date(ts(1)), new Date(ts(2))])
  })

  it("drops both orphan assistant(tool_use) and its preceding user on user_rollback", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "hi", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "text", text: "ok" }],
        stopReason: "end_turn",
      },
      { kind: "user", ts: ts(2), content: "crashed turn", id: "u2" },
      {
        kind: "assistant",
        ts: ts(3),
        content: [{ type: "tool_use", id: "tu_orphan", name: "Bash", input: { command: "pwd" } }],
        stopReason: "tool_use",
      },
      { kind: "user_rollback", ts: ts(4), reason: "draft_replaced" },
      { kind: "user", ts: ts(5), content: "new prompt", id: "u3" },
      {
        kind: "assistant",
        ts: ts(6),
        content: [{ type: "text", text: "all good" }],
        stopReason: "end_turn",
      },
    ]

    const folded = foldRecordsForDisplay(records)
    const timestamps = userTimestampsFromRecords(records)

    expect(timestamps).toHaveLength(folded.length)
    expect(timestamps).toEqual([new Date(ts(0)), new Date(ts(1)), new Date(ts(5)), new Date(ts(6))])
  })

  it("keeps kinds and userIdToIndex in sync across rewind and user_rollback", () => {
    const records: SessionRecord[] = [
      { kind: "user", ts: ts(0), content: "start", id: "u1" },
      {
        kind: "assistant",
        ts: ts(1),
        content: [{ type: "text", text: "reply" }],
        stopReason: "end_turn",
      },
      { kind: "user", ts: ts(2), content: "branch", id: "u2" },
      {
        kind: "assistant",
        ts: ts(3),
        content: [{ type: "text", text: "branch reply" }],
        stopReason: "end_turn",
      },
      { kind: "rewind", ts: ts(4), to: "u1", droppedCount: 3 },
      { kind: "user", ts: ts(5), content: "rolled back", id: "u3" },
      { kind: "user_rollback", ts: ts(6), reason: "draft_replaced" },
      // Stale rewind pointing at a rolled-back user id must be ignored.
      { kind: "rewind", ts: ts(7), to: "u3", droppedCount: 0 },
      { kind: "user", ts: ts(8), content: "final", id: "u4" },
    ]

    const folded = foldRecordsForDisplay(records)
    const timestamps = userTimestampsFromRecords(records)

    expect(timestamps).toHaveLength(folded.length)
    expect(timestamps).toEqual([new Date(ts(8))])
  })
})
