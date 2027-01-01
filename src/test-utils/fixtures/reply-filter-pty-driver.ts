/**
 * Driver for `e2e/reply-filter-pty.e2e.test.ts`. It runs in a private PTY,
 * with the real `process.stdin`, the real reply filter and the real
 * `EditorController`.
 *
 * Each trial blocks the event loop while the filter holds the first part of an
 * answer. The parent writes the second part during the block. The block ends
 * only when the parent wrote it and the 50 ms hold is over. Thus the hold
 * timer and the read are both due at the same time.
 *
 * Protocol on stdout: `READY <n>` (send the first part), `BLOCKED <n>` (send
 * the second part, then make the file `<dir>/<n>`), `RESULT <json>` at the end.
 *
 * Env: `RF_DIR` is the folder of the flag files. `RF_PHASES` has one letter for
 * each trial, the place of the block: `d` the read callback, `t` a timer,
 * `i` a `setImmediate` callback. `RF_EXTRA_READ=0` removes the extra read
 * before the release.
 */
import { existsSync, writeSync } from "node:fs"
import { join } from "node:path"

import { FakeCompositor, FakeOutput } from "../../editor-controller.fixtures.ts"
import { EditorController } from "../../editor-controller.ts"
import type { ProbeReply } from "../../ui/terminal/probe-types.ts"
import { createReplyFilter, type ReplyFilterTimers } from "../../ui/terminal/reply-filter.ts"

const HOLD_MS = 50
const dir = process.env.RF_DIR ?? ""
const phases = process.env.RF_PHASES ?? ""
const extraRead = process.env.RF_EXTRA_READ !== "0"

/** The result of one trial. */
export interface TrialResult {
  /** What the editor got. Empty: no leak. */
  bytes: string
  text: string
  replies: ProbeReply[]
  /** True when the hold timer ran before the second read. */
  timerFirst: boolean
}

function block(n: number): void {
  const start = performance.now()
  writeSync(1, `BLOCKED ${n}\n`)
  while (!existsSync(join(dir, String(n))) || performance.now() - start < HOLD_MS * 2) {
    Bun.sleepSync(2)
  }
}

async function trial(n: number, phase: string): Promise<TrialResult> {
  let reads = 0
  let timerFirst = false
  const timers: ReplyFilterTimers = {
    setTimeout: (cb, ms) =>
      setTimeout(() => {
        if (ms === HOLD_MS && reads === 1) timerFirst = true
        cb()
      }, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setImmediate: (cb) => (extraRead ? setImmediate(cb) : cb()),
    clearImmediate: (handle) => clearImmediate(handle as ReturnType<typeof setImmediate>),
  }
  const replies: ProbeReply[] = []
  const input = createReplyFilter(process.stdin, { onReply: (r) => replies.push(r), timers })
  const editor = new EditorController({
    prompt: "> ",
    continuationPrompt: "  ",
    compositor: new FakeCompositor() as any,
    stdin: input,
    output: new FakeOutput() as any,
  })
  let bytes = ""
  const record = (chunk: string) => {
    bytes += chunk
  }
  // It runs after the filter, so the hold timer is active before the block.
  const onRead = () => {
    reads++
    if (reads !== 1) return
    if (phase === "d") block(n)
    else if (phase === "t") setTimeout(() => block(n), 1)
    else setImmediate(() => block(n))
  }
  editor.start()
  input.on("data", record)
  process.stdin.on("data", onRead)
  writeSync(1, `READY ${n}\n`)
  const end = performance.now() + 5_000
  while (reads < 2 && performance.now() < end) await Bun.sleep(5)
  await Bun.sleep(HOLD_MS * 2)
  const text = editor.buffer().toString()
  process.stdin.off("data", onRead)
  input.off("data", record)
  editor.stop()
  return { bytes, text, replies, timerFirst }
}

const results: TrialResult[] = []
for (const [n, phase] of phases.split("").entries()) results.push(await trial(n, phase))
writeSync(1, `RESULT ${JSON.stringify(results)}\n`)
process.exit(0)
