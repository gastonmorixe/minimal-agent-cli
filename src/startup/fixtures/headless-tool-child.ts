/**
 * Child process for `headless-turn-signal.test.ts`: an ordinary `-p` run whose
 * tool runs for 60 s. It writes `REQUEST <n>` on stderr for each model request
 * and `TOOL` when the tool runs.
 *
 * Usage: bun run headless-tool-child.ts ROUTE (`text` or `stream-json`)
 *
 * @module host/startup/fixtures/headless-tool-child
 */

import { createRuntime } from "@minimal-agent/core"
import type { ReplAgentLike } from "../../repl.ts"
import type { TestSendResult } from "../../test-utils/transport-types.ts"
import { runNonInteractivePrompt } from "../run-non-interactive.ts"

let requests = 0
const sendFn = async function* (): AsyncGenerator<string, TestSendResult, undefined> {
  process.stderr.write(`REQUEST ${++requests}\n`)
  yield ""
  return {
    blocks: [{ type: "tool_use" as const, id: `t${requests}`, name: "Wait", input: {} }],
    text: "",
    stopReason: "tool_use",
  } as TestSendResult
}

const session = createRuntime().openSession({
  auth: { type: "api-key", token: "test-token" },
  model: "test-model",
  toolRegistry: { list: () => [{ name: "Wait", description: "d", input_schema: {} }] },
  toolExecutor: {
    execute: async () => {
      process.stderr.write("TOOL\n")
      await new Promise((resolve) => setTimeout(resolve, 60_000))
      return { content: "ok", isError: false }
    },
  },
  sendFn: sendFn as never,
})
const eventRoute = process.argv[2] === "stream-json"

await runNonInteractivePrompt({
  agent: Object.assign(session.agentCore(), {
    pluginLoader: () => null,
  }) as unknown as ReplAgentLike,
  prompt: "go",
  formatterCmd: undefined,
  showHeader: false,
  wantJsonOutput: false,
  outputSchema: undefined,
  loader: null,
  cwd: process.cwd(),
  outputFormat: eventRoute ? "stream-json" : "text",
  ...(eventRoute ? { openEventStreamSession: async () => session } : {}),
})
