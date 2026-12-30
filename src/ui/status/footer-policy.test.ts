/** Startup policy for old hosts, old plugins and explicit status bar choices. */
import { describe, expect, it } from "bun:test"
import { resolveFooterLayout } from "./footer-policy.ts"
import { makeSlot } from "./live-area-scheduler.fixtures.ts"

const sessionId = "01234567-89ab-cdef-0123-456789abcdef"
const env = { MINIMAL_AGENT_AGENT_NAME: "  Rowan  ", MINIMAL_AGENT_SESSION_ID: "not-current" }
const legacy = makeSlot({ pluginId: "quota-status", id: "quota", invoke: async () => null })

describe("resolveFooterLayout", () => {
  it("uses the host id, not an inherited session id", () => {
    expect(resolveFooterLayout(undefined, [], undefined, env)).toBeUndefined()
    expect(resolveFooterLayout(" ", [], undefined, env)).toBeUndefined()
    expect(resolveFooterLayout(sessionId, [], undefined, env)).toEqual({
      identity: { sid: "01234567", name: "Rowan" },
    })
  })

  it("keeps explicit segment order and sid omission even with no agent name", () => {
    const segments = ["model", "quota"]
    expect(
      resolveFooterLayout(sessionId, [], { segments }, { MINIMAL_AGENT_AGENT_NAME: " " }),
    ).toEqual({
      identity: { sid: "01234567" },
      segments,
    })
  })

  it("preserves the old quota footer but accepts other plugins and structured quota", () => {
    expect(resolveFooterLayout(sessionId, [legacy], undefined, env)).toBeUndefined()
    const other = { ...legacy, pluginId: "another-plugin" }
    const structured = { ...legacy, invokeFooterParts: async () => [] }
    for (const slots of [[other], [structured, other]]) {
      expect(resolveFooterLayout(sessionId, slots, undefined, env)?.identity.sid).toBe("01234567")
    }
  })

  it("keeps structured quota when the same plugin has a text telemetry slot", () => {
    const structured = { ...legacy, invokeFooterParts: async () => [] }
    const telemetry = makeSlot({
      pluginId: "quota-status",
      id: "telemetry",
      invoke: async () => null,
    })
    const layout = resolveFooterLayout(sessionId, [structured, telemetry], undefined, env)
    expect(layout?.identity).toEqual({ sid: "01234567", name: "Rowan" })
  })

  it("leaves explicit scripts and wrap mode in control", () => {
    expect(resolveFooterLayout(sessionId, [], { script: "paint" }, env)).toBeUndefined()
    const wrap = { ...env, MINIMAL_AGENT_QUOTA_OVERFLOW: "wrap" }
    expect(resolveFooterLayout(sessionId, [], undefined, wrap)).toBeUndefined()
  })
})
