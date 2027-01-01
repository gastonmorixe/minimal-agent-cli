/**
 * A token refresh that nobody waits for is saved before the CLI ends.
 *
 * The test spawns the REAL CLI (`src/index.ts`). The warm-up of the fixture
 * provider (`fixtures/ma-llm-refresh-end-fixture-plugin`) refreshes the token
 * of account 1, and the turn uses account 2. The fake token server is slow, so
 * the turn ends first. The server has then issued a new token pair, and the
 * old refresh token can be of no use: the new pair must be in the store.
 *
 * All tokens are synthetic, and the auth file is in a temp home. On macOS the
 * child runs with a sandbox profile that permits only localhost.
 *
 * @module e2e/refresh-at-exit.e2e.test
 */

import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import {
  constants,
  createServer,
  type Http2Server,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2"
import type { AddressInfo } from "node:net"
import { join } from "node:path"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { type IsolatedCliEnv, isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"

const PROVIDER = "refresh-end-fixture"
const MODEL = "refresh-end-fixture-model"
const WARMUP_CRED = `${PROVIDER}-1`
const TURN_CRED = `${PROVIDER}-2`
const OLD = { tokenType: "oauth", accessToken: "synthetic-at-1", refreshToken: "synthetic-rt-1" }
const NEW = { tokenType: "oauth", accessToken: "synthetic-at-2", refreshToken: "synthetic-rt-2" }
/** Longer than the 1 s that the network client gives an open request at its close. */
const SLOW_REPLY_MS = 3_000
const SLOW_LINE =
  "[minimal-agent] Saving a refreshed login before exit. This ends in 25 s at most.\n"
const UNSAVED_LINE =
  "[minimal-agent] The login refresh did not finish. You may need to sign in again.\n"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const LOCALHOST_ONLY = [
  "(version 1)",
  "(allow default)",
  "(deny network*)",
  // Not `network*` with `local ip`: that also permits a connect to each address.
  '(allow network-bind (local ip "localhost:*"))',
  '(allow network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote ip "localhost:*"))',
].join("\n")
const SANDBOX = process.platform === "darwin" ? ["/usr/bin/sandbox-exec", "-p", LOCALHOST_ONLY] : []
/**
 * macOS refuses a sandbox in a sandbox. Then the CLI cannot start with this
 * profile, and the tests must not start it without the profile: they skip.
 */
const SANDBOX_REFUSED =
  SANDBOX.length > 0 &&
  Bun.spawnSync([...SANDBOX, "/usr/bin/true"], { env: {} }).stderr.includes("sandbox_apply")
if (SANDBOX_REFUSED) {
  console.warn("[refresh-at-exit] skipped: macOS refused a sandbox in the sandbox of this run")
}

let iso: IsolatedCliEnv | undefined
let server: Http2Server | undefined
const sessions = new Set<ServerHttp2Session>()

afterEach(() => {
  for (const s of sessions) s.destroy()
  sessions.clear()
  server?.close()
  server = undefined
  iso?.cleanup()
  iso = undefined
})

/** Start the fake token server. `replyMs: null` never answers. `fail` breaks the request then. */
async function startTokenServer(
  replyMs: number | null,
  seenFile: string,
  fail = false,
): Promise<string> {
  const s = createServer()
  server = s
  s.on("session", (session) => {
    sessions.add(session)
    session.on("error", () => {})
  })
  s.on("stream", (raw) => {
    const stream = raw as ServerHttp2Stream
    stream.on("error", () => {})
    writeFileSync(seenFile, "seen")
    if (replyMs === null) return
    setTimeout(() => {
      if (stream.destroyed || stream.closed) return
      if (fail) return stream.close(constants.NGHTTP2_INTERNAL_ERROR)
      stream.respond({ ":status": 200, "content-type": "application/json" })
      stream.end(JSON.stringify(NEW))
    }, replyMs)
  })
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

interface RunOptions {
  /** Reply time of the token server, `null` for no reply. Absent: no refresh starts. */
  replyMs?: number | null
  /** The token request fails after `replyMs`. */
  replyFails?: boolean
  args?: string[]
  env?: Record<string, string>
  /** Run the REPL in a terminal and type this line after the token request, not one prompt. */
  repl?: string
  /** Send this signal to the CLI after the turn ends. */
  signalAfterTurn?: NodeJS.Signals
}

/** Run one prompt with the real CLI. */
async function runCli(opts: RunOptions) {
  iso = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-refresh-end-home-" })
  const plugins = join(iso.home, "plugins")
  mkdirSync(plugins, { recursive: true })
  mkdirSync(iso.agentHome, { recursive: true })
  for (const dir of [
    join(import.meta.dir, "fixtures", "ma-llm-refresh-end-fixture-plugin"),
    join(CLI_ROOT, "src", "startup", "fixtures", "plugins", "ma-text-stub-fixture-plugin"),
  ]) {
    symlinkSync(dir, join(plugins, dir.slice(dir.lastIndexOf("/") + 1)))
  }
  const authFile = join(iso.agentHome, "auth.jsonc")
  const store = new AuthStore({ path: authFile })
  store.set(PROVIDER, WARMUP_CRED, OLD)
  store.set(PROVIDER, TURN_CRED, { ...OLD, accessToken: "synthetic-at-turn" })

  const seenFile = join(iso.home, "token-request-seen")
  const turnDone = join(iso.home, "turn-done")
  const url =
    opts.replyMs === undefined
      ? undefined
      : await startTokenServer(opts.replyMs, seenFile, opts.replyFails)
  const screen: string[] = []
  const p = Bun.spawn(
    [
      ...SANDBOX,
      process.execPath,
      "src/index.ts",
      "--skip-quota",
      "--credential-name",
      TURN_CRED,
      ...(opts.args ?? []),
      ...(opts.repl === undefined ? ["--prompt", "hello"] : []),
    ],
    {
      cwd: CLI_ROOT,
      ...(opts.repl === undefined
        ? { stdin: "ignore", stdout: "pipe", stderr: "pipe" }
        : {
            terminal: {
              cols: 120,
              rows: 30,
              data: (_t: unknown, d: Uint8Array) => void screen.push(new TextDecoder().decode(d)),
            },
          }),
      timeout: 60_000,
      env: {
        ...iso.env,
        NODE_ENV: "test",
        MINIMAL_AGENT_AUTH_FILE: authFile,
        MINIMAL_AGENT_PROVIDER: PROVIDER,
        MINIMAL_AGENT_MODEL: MODEL,
        MINIMAL_AGENT_PLUGIN_SIBLINGS: plugins,
        MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
        REFRESH_END_SEEN: seenFile,
        REFRESH_END_TURN_DONE: turnDone,
        ...(url ? { REFRESH_END_URL: url } : {}),
        ...(opts.repl === undefined ? {} : { TERM: "xterm-256color" }),
        ...opts.env,
      },
    },
  )
  if (opts.signalAfterTurn) {
    while (!existsSync(turnDone) && p.exitCode === null) await Bun.sleep(20)
    // Let the run reach its end wait.
    await Bun.sleep(700)
    p.kill(opts.signalAfterTurn)
  }
  if (opts.repl !== undefined) {
    while (!existsSync(seenFile) && p.exitCode === null) await Bun.sleep(20)
    // Let the editor take the keys.
    await Bun.sleep(700)
    p.terminal?.write(`${opts.repl}\r`)
  }
  const text = (s: ReadableStream | number | null | undefined): Promise<string> =>
    s instanceof ReadableStream ? new Response(s).text() : Promise.resolve("")
  const [exitCode, stdout, stderr] = await Promise.all([p.exited, text(p.stdout), text(p.stderr)])
  const endMs = existsSync(turnDone) ? Date.now() - Number(readFileSync(turnDone, "utf8")) : -1
  return {
    exitCode,
    stdout,
    stderr,
    /** All that a REPL run wrote to its terminal. */
    screen: screen.join(""),
    /** Time from the end of the turn to the end of the process. */
    endMs,
    requested: existsSync(seenFile),
    saved: store.getSecrets(PROVIDER, WARMUP_CRED),
  }
}

/** How many times the two notice lines are in `text`: [slow, unsaved]. */
function noticeCounts(text: string): [number, number] {
  return [text.split(SLOW_LINE).length - 1, text.split(UNSAVED_LINE).length - 1]
}

/** The profile check needs macOS, and no sandbox around this run. */
const SKIP_PROFILE = SANDBOX.length === 0 || SANDBOX_REFUSED

describe.skipIf(SKIP_PROFILE)("the sandbox profile of the CLI", () => {
  it("refuses a connect to an address that is not localhost", () => {
    // 192.0.2.1 is a documentation address (RFC 5737). No host has it.
    const cmd = [...SANDBOX, "/usr/bin/nc", "-v", "-z", "-G", "1", "192.0.2.1", "443"]
    const run = Bun.spawnSync(cmd, { env: {}, stdin: "ignore", timeout: 5_000 })
    expect(run.stderr.toString()).toContain("Operation not permitted")
    expect(run.exitCode).toBe(1)
  })
})

describe.skipIf(SANDBOX_REFUSED)("a token refresh that runs at the end of the CLI", () => {
  it("is saved after a successful run", async () => {
    const run = await runCli({ replyMs: SLOW_REPLY_MS })
    expect(run.stdout).toContain("Done.")
    expect(run.requested).toBe(true)
    expect(run.saved).toEqual(NEW)
    expect(run.exitCode).toBe(0)
    expect(noticeCounts(run.stderr)).toEqual([1, 0])
    expect(noticeCounts(run.stdout)).toEqual([0, 0])
  }, 60_000)

  it("is saved after a run that fails", async () => {
    const run = await runCli({ replyMs: SLOW_REPLY_MS, env: { REFRESH_END_FAIL: "1" } })
    expect(run.stderr).toContain("turn failed")
    expect(run.requested).toBe(true)
    expect(run.saved).toEqual(NEW)
    expect(run.exitCode).toBe(1)
    expect(noticeCounts(run.stderr)).toEqual([1, 0])
  }, 60_000)

  it("is saved after a stream-json run that fails", async () => {
    const run = await runCli({
      replyMs: SLOW_REPLY_MS,
      args: ["--output-format", "stream-json"],
      env: { REFRESH_END_FAIL: "1" },
    })
    expect(run.stdout).toContain('"run_finished"')
    expect(run.requested).toBe(true)
    expect(run.saved).toEqual(NEW)
    expect(run.exitCode).toBe(1)
    expect(noticeCounts(run.stderr)).toEqual([1, 0])
    for (const line of run.stdout.trimEnd().split("\n")) JSON.parse(line)
  }, 60_000)

  it("prints no notice when the refresh is fast", async () => {
    const run = await runCli({ replyMs: 400 })
    expect(run.exitCode).toBe(0)
    expect(run.saved).toEqual(NEW)
    expect(noticeCounts(run.stderr)).toEqual([0, 0])
  }, 60_000)

  it("tells the user when the refresh fails during the wait", async () => {
    const run = await runCli({ replyMs: SLOW_REPLY_MS, replyFails: true })
    expect(run.exitCode).toBe(0)
    expect(run.saved).toEqual(OLD)
    expect(noticeCounts(run.stderr)).toEqual([1, 1])
    expect(noticeCounts(run.stdout)).toEqual([0, 0])
  }, 60_000)

  it("is saved after /exit in the REPL", async () => {
    const run = await runCli({ replyMs: SLOW_REPLY_MS, repl: "/exit" })
    expect(run.requested).toBe(true)
    expect(run.exitCode).toBe(0)
    expect(run.saved).toEqual(NEW)
    expect(run.screen).toContain(SLOW_LINE.trimEnd())
  }, 60_000)

  it("adds no wait when no refresh runs", async () => {
    const run = await runCli({})
    expect(run.exitCode).toBe(0)
    expect(run.requested).toBe(false)
    expect(run.endMs).toBeGreaterThanOrEqual(0)
    expect(run.endMs).toBeLessThan(2_000)
    expect(noticeCounts(run.stderr)).toEqual([0, 0])
  }, 60_000)

  it("does not hold the CLI after Ctrl+C", async () => {
    const run = await runCli({ replyMs: null, signalAfterTurn: "SIGINT" })
    expect(run.requested).toBe(true)
    expect(run.exitCode).toBe(130)
    expect(run.endMs).toBeLessThan(5_000)
    expect(run.saved).toEqual(OLD)
  }, 60_000)

  // 25 s of real time, so only with E2E=1. The core test of
  // `waitForCredentialRefreshes` covers the limit in the normal suite.
  it.skipIf(process.env.E2E !== "1")(
    "ends at the limit when the token server never answers",
    async () => {
      const run = await runCli({ replyMs: null })
      expect(run.exitCode).toBe(0)
      expect(run.endMs).toBeGreaterThan(20_000)
      expect(run.endMs).toBeLessThan(30_000)
      expect(run.saved).toEqual(OLD)
      expect(noticeCounts(run.stderr)).toEqual([1, 1])
      expect(noticeCounts(run.stdout)).toEqual([0, 0])
    },
    60_000,
  )
})
