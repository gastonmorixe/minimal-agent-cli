/**
 * The prompt of a one-shot run has the origin `user` in the session record, on
 * the text route and on the event route.
 *
 * @module startup/run-non-interactive.origin.test
 */

import { expect, it } from "bun:test"
import type { ReplAgentLike } from "../repl.ts"
import { runNonInteractivePrompt } from "./run-non-interactive.ts"

const INPUT = {
  prompt: "hello",
  formatterCmd: undefined,
  showHeader: false,
  wantJsonOutput: false,
  outputSchema: undefined,
  loader: null,
  cwd: process.cwd(),
}

it("the text route gives the origin user", async () => {
  const origins: unknown[] = []
  const agent: ReplAgentLike = {
    pluginLoader: () => null,
    // biome-ignore lint/correctness/useYield: the run has no text
    async *run(_text, opts) {
      origins.push(opts?.origin)
      return { outcome: "completed", stopReason: "end_turn" } as never
    },
  }
  await runNonInteractivePrompt({ ...INPUT, agent })
  expect(origins).toEqual([{ source: "user" }])
})

it("the event route gives the origin user", async () => {
  const origins: unknown[] = []
  const session = {
    id: "s",
    run(_text: string, opts: { origin?: unknown }) {
      origins.push(opts.origin)
      const result = Promise.resolve({ outcome: "completed", stopReason: "end_turn" })
      return Object.assign((async function* () {})(), { result })
    },
  }
  await runNonInteractivePrompt({
    ...INPUT,
    agent: { pluginLoader: () => null } as never,
    outputFormat: "json",
    openEventStreamSession: async () => session as never,
    stdout: () => {},
  })
  expect(origins).toEqual([{ source: "user" }])
})
