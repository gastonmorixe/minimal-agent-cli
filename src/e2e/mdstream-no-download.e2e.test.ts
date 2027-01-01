/**
 * `MINIMAL_AGENT_NO_BINARY_SETUP=1` on the real CLI: a start with no mdstream
 * makes no request, so a stalled network cannot hold it.
 *
 * The child gets a proxy that accepts a connection and never answers. The
 * control run without the key shows that the proxy sees the download.
 */

import { afterAll, describe, expect, it } from "bun:test"
import { dirname, join } from "node:path"

import { isolatedCliEnv } from "../test-utils/isolated-cli-env.ts"
import { siblingPluginPresent } from "../test-utils/sibling-repo.ts"

const HAVE_PROVIDER = siblingPluginPresent("ma-llm-opencode-go-plugin")

const ISO = isolatedCliEnv({ prefix: "ma-e2e-no-mdstream-home-" })
let requests: string[] = []
const proxy = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    data(_socket, data) {
      requests.push(data.toString().split("\r\n")[0] ?? "")
    },
  },
})
afterAll(() => {
  proxy.stop(true)
  ISO.cleanup()
})

/** Start one prompt run with no mdstream on PATH and the stalled proxy. */
function startCli(extra: Record<string, string>) {
  requests = []
  const url = `http://127.0.0.1:${proxy.port}`
  return Bun.spawn(
    [process.execPath, join(import.meta.dir, "..", "index.ts"), "--skip-quota", "-p", "go"],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...ISO.env,
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        HTTPS_PROXY: url,
        https_proxy: url,
        NO_PROXY: "",
        no_proxy: "",
        NODE_ENV: "test",
        MINIMAL_AGENT_TEST_AUTH: "1",
        MINIMAL_AGENT_TRANSPORT: "test",
        MINIMAL_AGENT_TEST_RESPONSE: "plain answer",
        MINIMAL_AGENT_PROVIDER: "opencode-go",
        MINIMAL_AGENT_MODEL: "qwen3.7-plus",
        ...extra,
      },
    },
  )
}

describe.skipIf(!HAVE_PROVIDER)("mdstream download switch (e2e)", () => {
  it("starts with plain output and makes no request", async () => {
    const p = startCli({ MINIMAL_AGENT_NO_BINARY_SETUP: "1" })
    const [exitCode, stdout, stderr] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ])
    expect(requests).toEqual([])
    expect(exitCode).toBe(0)
    expect(stdout).toContain("plain answer")
    expect(stderr).toContain("MINIMAL_AGENT_NO_BINARY_SETUP=1 skips its download")
  }, 20_000)

  it("control: without the key, the proxy sees a request to github.com", async () => {
    const p = startCli({ MINIMAL_AGENT_NO_BINARY_SETUP: "0" })
    try {
      const end = Date.now() + 15_000
      while (requests.length === 0 && Date.now() < end) await Bun.sleep(20)
      expect(requests[0]).toStartWith("CONNECT github.com:443")
    } finally {
      p.kill("SIGKILL")
      await p.exited
    }
  }, 20_000)
})
