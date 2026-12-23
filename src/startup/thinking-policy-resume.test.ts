/**
 * Unit tests for CLI resume and fork `initialThinkingPolicy` wiring:
 * - `prepareHostResume` extracts `initialThinkingPolicy` via `lastThinkingPolicy(records)`.
 * - `loadResumeState` + `resumeSeedDeps` extract and forward `initialThinkingPolicy` across
 *   resume and `SessionStore.fork` (latched `strip`, latched `strip_all`, and legacy `undefined`).
 * - `InteractiveSession.create` forwards `initialThinkingPolicy` into core on both the
 *   storeless open path and `resumeFrom`.
 *
 * @module startup/thinking-policy-resume.test
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { AuthResult } from "@minimal-agent/core/host/auth"
import {
  clearModelRegistry,
  type ModelEntry,
  registerModel,
} from "@minimal-agent/core/host/model-registry"
import type { BuildAgentCoreDeps } from "@minimal-agent/core/host-kit/build-agent-core"
import { SessionStore } from "@minimal-agent/core/host-kit/session-store"
import { defaultCapabilities } from "@minimal-agent/core/plugin-api/llm/capabilities"
import type { ContentBlock, Message } from "@minimal-agent/core/sdk/messages"

import { InteractiveSession } from "../interactive-session.ts"
import type {
  TestSendParams as SendOptions,
  TestSendResult as StreamedResponse,
} from "../test-utils/transport-types.ts"
import { prepareHostResume } from "./host-resume.ts"
import { loadResumeState, resumeSeedDeps } from "./resume-load.ts"

const AUTH: AuthResult = { type: "api-key", token: "test-token" }
const MODEL_ID = "cli-resume-keep-test-model"
const SID_STRIP = "11111111-1111-4111-8111-111111111111"
const SID_STRIP_ALL = "22222222-2222-4222-8222-222222222222"
const SID_LEGACY = "33333333-3333-4333-8333-333333333333"
const SID_FORK = "44444444-4444-4444-8444-444444444444"

const think = (label: string): ContentBlock => ({
  type: "thinking",
  thinking: label,
  signature: `sig-${label}`,
})

const hasThinking = (m: Message): boolean =>
  typeof m.content !== "string" && m.content.some((b) => b.type === "thinking")

function registerKeepAllModel(): void {
  const base = defaultCapabilities()
  registerModel({
    id: MODEL_ID,
    providerId: "test-provider",
    surfaceId: "messages-shape",
    displayName: MODEL_ID,
    capabilities: {
      ...base,
      caching: { ...base.caching, explicit: true },
      priorThinking: "keep-all",
      thinkingHistoryKeep: true,
    },
    pricing: { inputUSD: 0, outputUSD: 0, cacheWriteUSD: 0, cacheReadUSD: 0 },
  } as ModelEntry)
}

function seedSession(
  dir: string,
  sid: string,
  policy?: Parameters<SessionStore["appendThinkingPolicy"]>[0],
): void {
  const store = SessionStore.open({
    sid,
    dir,
    model: MODEL_ID,
    cwd: process.cwd(),
    systemHash: "s",
    toolsHash: "t",
    agentVersion: "test",
  })
  store.appendUser("turn 1")
  store.appendAssistant([think("t1"), { type: "text", text: "a1" }], "end_turn")
  store.appendUser("turn 2")
  store.appendAssistant([think("t2"), { type: "text", text: "a2" }], "end_turn")
  if (policy) store.appendThinkingPolicy(policy)
}

function baseDeps(seen: SendOptions[]): BuildAgentCoreDeps {
  return {
    auth: AUTH,
    model: MODEL_ID,
    providerId: "test-provider",
    thinkingHistory: "keep",
    sendFn: async function* (
      opts: SendOptions,
    ): AsyncGenerator<string, StreamedResponse, undefined> {
      seen.push(opts)
      yield "ok"
      return {
        blocks: [think("t-new"), { type: "text", text: "ok" }],
        text: "ok",
        stopReason: "end_turn",
      } as StreamedResponse
    },
    loader: null,
    modeManager: null,
    store: null,
    blobStore: null,
    saveEcho: null,
    turnAttachments: [],
  }
}

async function drain(gen: AsyncGenerator<string, unknown, undefined>): Promise<void> {
  for await (const _ of gen) {
    // drain
  }
}

describe("CLI resume/fork initialThinkingPolicy wiring", () => {
  let homeDir: string
  let sessionsDir: string
  const prevHome = process.env.MINIMAL_AGENT_HOME

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "cli-thinking-policy-"))
    sessionsDir = join(homeDir, "sessions")
    process.env.MINIMAL_AGENT_HOME = homeDir
    registerKeepAllModel()
  })

  afterEach(() => {
    clearModelRegistry()
    if (prevHome === undefined) delete process.env.MINIMAL_AGENT_HOME
    else process.env.MINIMAL_AGENT_HOME = prevHome
    rmSync(homeDir, { recursive: true, force: true })
  })

  it("prepareHostResume extracts latched strip and strip_all, and leaves legacy undefined", () => {
    seedSession(sessionsDir, SID_STRIP, {
      ts: "2026-12-20T00:00:00.000Z",
      mode: "strip",
      ladderStep: "strip",
      reason: "invalid_signature",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 1,
    })
    seedSession(sessionsDir, SID_STRIP_ALL, {
      ts: "2026-12-20T00:01:00.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "provider_rejected_thinking",
    })
    seedSession(sessionsDir, SID_LEGACY)

    const base = baseDeps([])
    const stripResume = prepareHostResume(SID_STRIP, base, sessionsDir)
    expect(stripResume.deps.initialThinkingPolicy).toMatchObject({
      kind: "thinking_policy",
      ts: "2026-12-20T00:00:00.000Z",
      mode: "strip",
      ladderStep: "strip",
      reason: "invalid_signature",
      reprobeAfterCompactions: 2,
      compactionsSinceLatch: 1,
    })

    const stripAllResume = prepareHostResume(SID_STRIP_ALL, base, sessionsDir)
    expect(stripAllResume.deps.initialThinkingPolicy).toMatchObject({
      kind: "thinking_policy",
      ts: "2026-12-20T00:01:00.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "provider_rejected_thinking",
    })

    const legacyResume = prepareHostResume(SID_LEGACY, base, sessionsDir)
    expect(legacyResume.deps.initialThinkingPolicy).toBeUndefined()
  })

  it("loadResumeState and resumeSeedDeps extract policy and survive SessionStore.fork", () => {
    seedSession(sessionsDir, SID_STRIP_ALL, {
      ts: "2026-12-20T00:02:00.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "thinking_400",
    })
    seedSession(sessionsDir, SID_LEGACY)

    SessionStore.fork({
      srcSid: SID_STRIP_ALL,
      dstSid: SID_FORK,
      dir: sessionsDir,
      model: MODEL_ID,
      cwd: process.cwd(),
      systemHash: "s",
      toolsHash: "t",
      agentVersion: "test",
    })

    const direct = loadResumeState(SID_STRIP_ALL, process.env)
    expect(direct.initialThinkingPolicy?.ladderStep).toBe("strip_all")
    expect(direct.initialThinkingPolicy?.reason).toBe("thinking_400")
    expect(resumeSeedDeps(direct).initialThinkingPolicy).toEqual(direct.initialThinkingPolicy)

    const forked = loadResumeState(SID_FORK, process.env)
    expect(forked.initialThinkingPolicy).toEqual(direct.initialThinkingPolicy)
    expect(resumeSeedDeps(forked).initialThinkingPolicy).toEqual(direct.initialThinkingPolicy)

    const legacy = loadResumeState(SID_LEGACY, process.env)
    expect(legacy.initialThinkingPolicy).toBeUndefined()
    expect(resumeSeedDeps(legacy)).toEqual({})
    expect(resumeSeedDeps(null)).toEqual({})
  })

  it("InteractiveSession forwards initialThinkingPolicy on storeless open and resumeFrom", async () => {
    seedSession(sessionsDir, SID_STRIP, {
      ts: "2026-12-20T00:03:00.000Z",
      mode: "strip",
      ladderStep: "strip",
      reason: "thinking_400",
    })
    seedSession(sessionsDir, SID_LEGACY)

    // 1. Storeless open path: seeded via loadResumeState + resumeSeedDeps.
    const resumed = loadResumeState(SID_STRIP, process.env)
    const storelessSeen: SendOptions[] = []
    const storelessSession = await InteractiveSession.create({
      ...baseDeps(storelessSeen),
      initialMessages: resumed.initialMessages,
      ...resumeSeedDeps(resumed),
    })
    await drain(storelessSession.run("turn 3"))
    await drain(storelessSession.run("turn 4"))
    const storelessAssistants = (storelessSeen[1]?.messages ?? []).filter(
      (m) => m.role === "assistant",
    )
    expect(storelessAssistants).toHaveLength(3)
    // Latched `strip`: older assistant turns (A0, A1) are stripped; only newest (A2) keeps thinking.
    expect(hasThinking(storelessAssistants[0]!)).toBe(false)
    expect(hasThinking(storelessAssistants[1]!)).toBe(false)
    expect(hasThinking(storelessAssistants[2]!)).toBe(true)

    // 2. Store-backed `resumeFrom` path with latched `strip_all`: stays latched across turns.
    seedSession(sessionsDir, SID_STRIP_ALL, {
      ts: "2026-12-20T00:04:00.000Z",
      mode: "strip",
      ladderStep: "strip_all",
      reason: "thinking_400",
    })
    const resumeSeen: SendOptions[] = []
    const resumedSession = await InteractiveSession.create({
      ...baseDeps(resumeSeen),
      resumeFrom: { sid: SID_STRIP_ALL, dir: sessionsDir },
    })
    await drain(resumedSession.run("turn 3"))
    await drain(resumedSession.run("turn 4"))
    const resumeAssistants = (resumeSeen[1]?.messages ?? []).filter((m) => m.role === "assistant")
    expect(resumeAssistants).toHaveLength(3)
    // Latched `strip_all`: every prior assistant turn (A0, A1, and newest A2) is stripped.
    expect(hasThinking(resumeAssistants[0]!)).toBe(false)
    expect(hasThinking(resumeAssistants[1]!)).toBe(false)
    expect(hasThinking(resumeAssistants[2]!)).toBe(false)

    // 3. Legacy session (no thinking_policy record) under keep normalizes A0 and keeps A1 + A2.
    const legacyState = loadResumeState(SID_LEGACY, process.env)
    const legacySeen: SendOptions[] = []
    const legacySession = await InteractiveSession.create({
      ...baseDeps(legacySeen),
      initialMessages: legacyState.initialMessages,
      ...resumeSeedDeps(legacyState),
    })
    await drain(legacySession.run("turn 3"))
    await drain(legacySession.run("turn 4"))
    const legacyAssistants = (legacySeen[1]?.messages ?? []).filter((m) => m.role === "assistant")
    expect(legacyAssistants).toHaveLength(3)
    expect(hasThinking(legacyAssistants[0]!)).toBe(false)
    expect(hasThinking(legacyAssistants[1]!)).toBe(true)
    expect(hasThinking(legacyAssistants[2]!)).toBe(true)
  })
})
