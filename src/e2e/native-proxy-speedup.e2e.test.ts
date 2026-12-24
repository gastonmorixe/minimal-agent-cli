/**
 * `--provider <id> --credential-name <name> --proxy-speedup-endpoint <url>`
 * with no `--api-key`, through the real CLI (`src/index.ts`).
 *
 * A local `Bun.serve` plays the delta proxy. The fixture provider
 * (`fixtures/ma-llm-native-proxy-fixture-plugin`) has an upstream URL that no
 * host answers, so an answer proves that the request went to the proxy. The
 * temp auth file has 2 fake keys, and the run pins the second one by email.
 *
 * Assert: the proxy gets the stored credential, the proxy key and the
 * upstream of the provider, a resume keeps the credential, an incompatible
 * model sends nothing, and the proxy key is in no output and in no file of
 * the agent home.
 *
 * @module e2e/native-proxy-speedup.e2e.test
 */

import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs"
import { basename, join } from "node:path"

import { AuthStore } from "@minimal-agent/core/host/auth-store"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { cleanSpawnEnv } from "./clean-spawn-env.ts"
import {
  NATIVE_PROXY_CHAT_MODEL,
  NATIVE_PROXY_OTHER_MODEL,
  NATIVE_PROXY_PROVIDER,
  NATIVE_PROXY_UPSTREAM,
} from "./fixtures/ma-llm-native-proxy-fixture-plugin/index.ts"

const CLI_ROOT = join(import.meta.dir, "..", "..")
const PROXY_KEY = "delta-key-7f3a-secret"
const PINNED = `${NATIVE_PROXY_PROVIDER}-2`
const SID = "3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f"

const ISO = isolatedCliEnv({ base: cleanSpawnEnv(), prefix: "ma-native-proxy-home-" })
const PLUGINS = join(ISO.home, "plugins")
mkdirSync(PLUGINS, { recursive: true })
for (const dir of [
  join(import.meta.dir, "fixtures", "ma-llm-native-proxy-fixture-plugin"),
  join(CLI_ROOT, "src", "startup", "fixtures", "plugins", "ma-text-stub-fixture-plugin"),
]) {
  symlinkSync(dir, join(PLUGINS, basename(dir)))
}
const store = new AuthStore({ path: join(ISO.agentHome, "auth.jsonc") })
store.set(NATIVE_PROXY_PROVIDER, `${NATIVE_PROXY_PROVIDER}-1`, {
  tokenType: "api-key",
  apiKey: "cred-default",
})
store.set(NATIVE_PROXY_PROVIDER, PINNED, {
  tokenType: "api-key",
  apiKey: "cred-pinned",
  email: "me@example.com",
})

interface Seen {
  path: string
  headers: Headers
  body: { canon?: number; model?: string; prefix_len?: number; turn_id?: string }
}
let seen: Seen[] = []
/** When set, the proxy relays this error of the upstream. */
let upstreamError: { status: number; code: string; message: string } | undefined

const proxy = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const body = (await req.json()) as Seen["body"]
    seen.push({ path: new URL(req.url).pathname, headers: req.headers, body })
    if (req.headers.get("x-delta-proxy-key") !== PROXY_KEY) {
      const error = { code: "unauthorized", message: "missing or invalid X-Delta-Proxy-Key" }
      return Response.json({ error }, { status: 401 })
    }
    if (upstreamError) {
      const { status, ...error } = upstreamError
      return Response.json(
        { error: { ...error, type: "upstream_error", upstream_status: status } },
        { status, headers: { "x-delta-proxy": "1" } },
      )
    }
    const frames = [
      { choices: [{ index: 0, delta: { content: "VIA-PROXY" }, finish_reason: "stop" }] },
      "[DONE]",
      { type: "delta.done", turn_id: body.turn_id, prefix_hash: "h1", prefix_len: 2 },
    ]
    const sse = frames.map((f) => `data: ${typeof f === "string" ? f : JSON.stringify(f)}\n\n`)
    return new Response(sse.join(""), {
      headers: { "content-type": "text/event-stream", "x-delta-proxy": "1" },
    })
  },
})

afterAll(() => {
  void proxy.stop(true)
  ISO.cleanup()
})

beforeEach(() => {
  seen = []
  upstreamError = undefined
})

async function runCli(args: string[], proxyKey = PROXY_KEY, env: Record<string, string> = {}) {
  const p = Bun.spawn(
    [
      "bun",
      "src/index.ts",
      "--skip-quota",
      "--formatter",
      "cat",
      "--header",
      "--provider",
      NATIVE_PROXY_PROVIDER,
      "--proxy-speedup-endpoint",
      `http://127.0.0.1:${proxy.port}`,
      "--proxy-speedup-key",
      proxyKey,
      ...args,
    ],
    {
      cwd: CLI_ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 40_000,
      env: {
        ...ISO.env,
        NODE_ENV: "test",
        MINIMAL_AGENT_PLUGIN_SIBLINGS: PLUGINS,
        MINIMAL_AGENT_NO_UPDATE_CHECK: "1",
        // Write the network logs too: the key must not be in them.
        MINIMAL_AGENT_NET_DBG: "1",
        ...env,
      },
    },
  )
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

/** Every file under `dir` that contains `text`. */
function filesWith(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile() && readFileSync(path, "utf8").includes(text))
}

const CHAT = ["--model", NATIVE_PROXY_CHAT_MODEL]
const PIN = ["--credential-name", "me@example.com"]

/** The proxy got one request with the credential of the provider. */
function expectNativeRequest(upstream = NATIVE_PROXY_UPSTREAM): void {
  expect(seen).toHaveLength(1)
  const [req] = seen
  expect(req?.path).toBe("/v1/delta/chat/completions")
  expect(req?.headers.get("authorization")).toBe("Bearer cred-pinned")
  expect(req?.headers.get("x-delta-proxy-key")).toBe(PROXY_KEY)
  expect(req?.headers.get("x-delta-upstream")).toBe(upstream)
  expect(req?.headers.get("x-native-identity")).toBe("fixture")
  expect(req?.body).toMatchObject({ canon: 1, model: NATIVE_PROXY_CHAT_MODEL, prefix_len: 0 })
}

describe("native provider through the delta proxy (real CLI)", () => {
  it("sends the stored credential to the proxy, and a resume keeps it", async () => {
    const first = await runCli([...CHAT, ...PIN, "--session-id", SID, "-p", "hi"])
    expect(first.stderr).not.toContain("fatal")
    expect(first.exitCode).toBe(0)
    expect(first.stdout).toContain("VIA-PROXY")
    expectNativeRequest()
    expect(first.stderr).toContain(`http://127.0.0.1:${proxy.port}/`)
    expect(first.stderr).toContain("(upstream=auto)")

    // The resume pins the credential of the session. It gives no --credential-name.
    seen = []
    // `--debug` prints the request headers.
    const again = await runCli([...CHAT, "--debug", "--resume", SID, "-p", "again"])
    expect(again.stderr).not.toContain("skipped")
    expect(again.exitCode).toBe(0)
    expect(again.stdout).toContain("VIA-PROXY")
    expectNativeRequest()

    // The session file, the network log and the debug dump are there, and none
    // has the proxy key.
    expect(filesWith(join(ISO.agentHome, "sessions"), "--proxy-speedup-key")).not.toEqual([])
    expect(filesWith(join(ISO.agentHome, "net-dbg"), "/v1/delta/chat/completions")).not.toEqual([])
    expect(again.stderr).toContain("x-delta-proxy-key")
    expect(filesWith(ISO.agentHome, PROXY_KEY)).toEqual([])
    expect(first.stdout + first.stderr + again.stdout + again.stderr).not.toContain(PROXY_KEY)
  }, 90_000)

  it("uses the proxy on the json route, with an explicit upstream", async () => {
    const upstream = "https://other-upstream.invalid/v1"
    const run = await runCli([
      ...CHAT,
      ...PIN,
      "--proxy-speedup-upstream",
      upstream,
      "--output-format",
      "json",
      "-p",
      "hi",
    ])
    expect(run.exitCode).toBe(0)
    expect(run.stdout).toContain("VIA-PROXY")
    expectNativeRequest(upstream)
    expect(run.stdout + run.stderr).not.toContain(PROXY_KEY)
  }, 60_000)

  it("ignores an env upstream and --api-key, and saves and prints neither (F1, F3, F4, F9)", async () => {
    const sid = "4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a"
    const secrets = ["sk-flag-secret", "env-up-secret", "url-secret"]
    const extra = ["--api-key", "sk-flag-secret", "--endpoint", "https://u:url-secret@h.invalid/v1"]
    const env = { MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM: "https://env-up-secret.invalid/v1" }
    const json = ["--output-format", "json"]
    const first = await runCli(
      [...CHAT, ...PIN, ...extra, ...json, "--session-id", sid, "-p", "hi"],
      PROXY_KEY,
      env,
    )
    expect(first.exitCode).toBe(0)
    // The upstream is the one of the provider, not the one of the env.
    expectNativeRequest()
    expect(first.stderr).toContain("MINIMAL_AGENT_PROXY_SPEEDUP_UPSTREAM is ignored")
    expect(first.stderr).toContain("--api-key is ignored")
    // Each stdout line is still JSON.
    for (const line of first.stdout.trim().split("\n")) expect(() => JSON.parse(line)).not.toThrow()

    // A resume of the session with the cut argv works.
    seen = []
    const again = await runCli([...CHAT, ...extra, "--resume", sid, "-p", "again"], PROXY_KEY, env)
    expect(again.exitCode).toBe(0)
    expectNativeRequest()

    expect(filesWith(join(ISO.agentHome, "sessions"), "https://h.invalid/v1")).not.toEqual([])
    for (const secret of secrets) {
      expect(filesWith(ISO.agentHome, secret)).toEqual([])
      expect(first.stdout + first.stderr + again.stdout + again.stderr).not.toContain(secret)
    }
  }, 90_000)

  it("stops at startup for a model with a different surface, and sends nothing", async () => {
    const run = await runCli(["--model", NATIVE_PROXY_OTHER_MODEL, ...PIN, "-p", "hi"])
    expect(run.exitCode).not.toBe(0)
    expect(run.stderr).toContain("--proxy-speedup-endpoint cannot be used with")
    expect(run.stderr).toContain("anthropic-messages")
    expect(run.stdout + run.stderr).not.toContain(PROXY_KEY)
    expect(seen).toEqual([])
  }, 60_000)

  it("with --api-key and no stored credential, says to remove --provider", async () => {
    const env = { MINIMAL_AGENT_AUTH_FILE: join(ISO.agentHome, "no-auth.jsonc") }
    const run = await runCli([...CHAT, "--api-key", "sk-flag-secret", "-p", "hi"], PROXY_KEY, env)
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain("To use --api-key with the delta proxy, remove --provider.")
    expect(run.stdout + run.stderr).not.toContain("sk-flag-secret")
    expect(run.stdout + run.stderr).not.toContain(PROXY_KEY)
    expect(seen).toEqual([])
  }, 60_000)

  it("a 400 of the upstream names a possible old proxy", async () => {
    upstreamError = { status: 400, code: "MissingSessionID", message: "Missing session ID" }
    const run = await runCli([...CHAT, ...PIN, "-p", "hi"])
    expect(run.exitCode).toBe(1)
    expect(run.stderr).toContain("MissingSessionID")
    expect(run.stderr).toContain("The delta proxy is possibly 0.2.3 or older")
  }, 60_000)

  it("a rejected proxy key fails with one request, and the key is not shown", async () => {
    const badKey = "delta-key-bad-secret"
    const run = await runCli([...CHAT, ...PIN, "-p", "hi"], badKey)
    expect(run.exitCode).not.toBe(0)
    expect(seen).toHaveLength(1)
    expect(run.stdout + run.stderr).toContain("X-Delta-Proxy-Key")
    expect(run.stdout + run.stderr).not.toContain(badKey)
    expect(filesWith(ISO.agentHome, badKey)).toEqual([])
  }, 60_000)
})
