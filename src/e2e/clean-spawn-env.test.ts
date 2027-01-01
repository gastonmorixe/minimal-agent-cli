import { describe, expect, it } from "bun:test"

import { cleanSpawnEnv } from "./clean-spawn-env.ts"

describe("cleanSpawnEnv", () => {
  it("drops every MINIMAL_AGENT_ key and keeps the other keys", () => {
    const out = cleanSpawnEnv({
      PATH: "/bin",
      HOME: "/home/x",
      MINIMAL_AGENT_DISABLE_PLUGINS: "intercom",
      MINIMAL_AGENT_FOO: "1",
    })
    expect(out).toEqual({ PATH: "/bin", HOME: "/home/x" })
    expect("MINIMAL_AGENT_DISABLE_PLUGINS" in out).toBe(false)
    expect("MINIMAL_AGENT_FOO" in out).toBe(false)
  })

  it("drops COLUMNS and LINES, so the child output does not follow the shell width", () => {
    const out = cleanSpawnEnv({ PATH: "/bin", COLUMNS: "71", LINES: "60" })
    expect(out).toEqual({ PATH: "/bin" })
  })

  it("drops every REX_ key and OSC7577_TOKEN, so no child can control the real Rex", () => {
    const out = cleanSpawnEnv({
      PATH: "/bin",
      REXX: "kept",
      REX_BLOCK: "fake-block",
      REX_BIN_DIR: "/fake/bin",
      OSC7577_TOKEN: "fake-token",
    })
    expect(out).toEqual({ PATH: "/bin", REXX: "kept" })
  })
})
