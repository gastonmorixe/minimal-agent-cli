import { describe, expect, test } from "bun:test"

import { publishSessionEnv, type SessionEnvValues } from "./session-env.ts"

const BASE_VALUES: SessionEnvValues = {
  model: "qwen3.7-plus",
  providerId: "opencode-go",
  sessionId: "11111111-1111-4111-8111-111111111111",
  pid: 4242,
  version: "0.1.0",
}

describe("publishSessionEnv", () => {
  test("writes MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS as 1 when true and 0 when false", () => {
    const envTrue: NodeJS.ProcessEnv = {}
    publishSessionEnv(envTrue, { ...BASE_VALUES, subagentUnclampedTools: true })
    expect(envTrue.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS).toBe("1")

    const envFalse: NodeJS.ProcessEnv = { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "1" }
    publishSessionEnv(envFalse, { ...BASE_VALUES, subagentUnclampedTools: false })
    expect(envFalse.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS).toBe("0")
  })

  test("leaves MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS unchanged when undefined", () => {
    const envUnset: NodeJS.ProcessEnv = {}
    publishSessionEnv(envUnset, BASE_VALUES)
    expect(envUnset.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS).toBeUndefined()

    const envPreset: NodeJS.ProcessEnv = { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "1" }
    publishSessionEnv(envPreset, BASE_VALUES)
    expect(envPreset.MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS).toBe("1")
  })
})
