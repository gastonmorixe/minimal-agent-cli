/**
 * Unit tests for `failStorelessResume` (S1 4.5 B, test U6b). A sub-agent
 * that resumes in place with no session store ends with the stream-json
 * failure lines and code 1. Every other run goes on and writes nothing.
 *
 * @module startup/entry-exit.test
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"

import { failStorelessResume, type StreamFailureState } from "./entry-exit.ts"
import { resetStreamJsonWriterForTests, setStreamJsonWrite } from "./stream-json-writer.ts"

let out: string[] = []
let errSpy: ReturnType<typeof spyOn<Console, "error">>

function lines(): Array<Record<string, unknown>> {
  return out
    .join("")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
}

function streamState(): StreamFailureState {
  return { args: ["-p", "next"], outputFormat: "stream-json" }
}

const neverExit = (code: number): never => {
  throw new Error(`exit ${code}`)
}

beforeEach(() => {
  resetStreamJsonWriterForTests()
  out = []
  setStreamJsonWrite((s) => out.push(s))
  errSpy = spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
  errSpy.mockRestore()
  resetStreamJsonWriterForTests()
})

describe("failStorelessResume", () => {
  it("a sub-agent with a store error writes error and run_finished failed, and returns 1", () => {
    const code = failStorelessResume(
      streamState(),
      "EACCES: permission denied",
      { MINIMAL_AGENT_SUBAGENT_ID: "A1" },
      neverExit,
    )
    expect(code).toBe(1)
    const got = lines()
    expect(got.map((l) => l.type)).toEqual(["error", "run_finished"])
    expect(JSON.stringify(got[0])).toContain("session store")
    expect(JSON.stringify(got[0])).toContain("EACCES: permission denied")
    expect(got[1]?.outcome).toBe("failed")
    expect(errSpy).toHaveBeenCalledTimes(1)
  })

  it("MINIMAL_AGENT_SUBAGENT_SID alone also counts as a sub-agent", () => {
    const code = failStorelessResume(
      streamState(),
      "boom",
      { MINIMAL_AGENT_SUBAGENT_SID: "s1" },
      neverExit,
    )
    expect(code).toBe(1)
    expect(lines().map((l) => l.type)).toEqual(["error", "run_finished"])
  })

  it("with no stream-json lines it exits with code 1 now", () => {
    expect(() =>
      failStorelessResume(
        { args: ["-p", "next"], outputFormat: "text" },
        "boom",
        { MINIMAL_AGENT_SUBAGENT_ID: "A1" },
        neverExit,
      ),
    ).toThrow("exit 1")
    expect(out).toEqual([])
  })

  it("no sub-agent env: returns undefined and writes nothing", () => {
    expect(failStorelessResume(streamState(), "boom", {}, neverExit)).toBeUndefined()
    expect(
      failStorelessResume(streamState(), "boom", { MINIMAL_AGENT_SUBAGENT_ID: "  " }, neverExit),
    ).toBeUndefined()
    expect(out).toEqual([])
    expect(errSpy).not.toHaveBeenCalled()
  })

  it("no store error: returns undefined and writes nothing", () => {
    const env = { MINIMAL_AGENT_SUBAGENT_ID: "A1" }
    expect(failStorelessResume(streamState(), undefined, env, neverExit)).toBeUndefined()
    expect(out).toEqual([])
    expect(errSpy).not.toHaveBeenCalled()
  })
})
