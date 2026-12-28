/**
 * Tests for `siblingPluginOrSkip`: the guard that skips a test block when a
 * plugin is absent, and fails it when `MA_REQUIRE_PLUGINS=1`.
 *
 * @module test-utils/sibling-repo.test
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { siblingPluginOrSkip } from "./sibling-repo.ts"

const ROOT = mkdtempSync(join(tmpdir(), "cli-sibling-repo-"))
const PRESENT = "ma-present-plugin"
const ABSENT = "ma-absent-plugin"
const LABEL = "the block under test"
mkdirSync(join(ROOT, PRESENT))
writeFileSync(join(ROOT, PRESENT, "provider.json"), "{}\n")

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true })
})

describe("siblingPluginOrSkip", () => {
  let savedRequire: string | undefined
  let warn: Mock<typeof console.warn>

  beforeEach(() => {
    savedRequire = process.env.MA_REQUIRE_PLUGINS
    delete process.env.MA_REQUIRE_PLUGINS
    warn = spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    if (savedRequire === undefined) delete process.env.MA_REQUIRE_PLUGINS
    else process.env.MA_REQUIRE_PLUGINS = savedRequire
  })

  it("returns true for a present dir, with no warning", () => {
    expect(siblingPluginOrSkip(PRESENT, { label: LABEL, root: ROOT })).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it("returns true for a present file in the dir", () => {
    const opts = { label: LABEL, root: ROOT, file: "provider.json" }
    expect(siblingPluginOrSkip(PRESENT, opts)).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it("a present dir passes also when the plugins are required", () => {
    process.env.MA_REQUIRE_PLUGINS = "1"
    expect(siblingPluginOrSkip(PRESENT, { label: LABEL, root: ROOT })).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })

  it("returns false with one SKIP line when the dir is absent", () => {
    expect(siblingPluginOrSkip(ABSENT, { label: LABEL, root: ROOT })).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    const line = String(warn.mock.calls[0]?.[0])
    expect(line.startsWith("[sibling-plugins] SKIP")).toBe(true)
    expect(line).toContain(join(ROOT, ABSENT))
    expect(line).toContain(LABEL)
    expect(line).toContain("minimal-agent-plugins")
  })

  it("checks the file, not only the dir", () => {
    const opts = { label: LABEL, root: ROOT, file: "manifest.json" }
    expect(siblingPluginOrSkip(PRESENT, opts)).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(join(ROOT, PRESENT, "manifest.json"))
  })

  it("throws when the dir is absent and MA_REQUIRE_PLUGINS is 1", () => {
    process.env.MA_REQUIRE_PLUGINS = "1"
    let message = ""
    try {
      siblingPluginOrSkip(ABSENT, { label: LABEL, root: ROOT })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message.startsWith("[sibling-plugins]")).toBe(true)
    expect(message).toContain("MA_REQUIRE_PLUGINS=1")
    expect(message).toContain(join(ROOT, ABSENT))
    expect(message).toContain(LABEL)
    expect(warn).not.toHaveBeenCalled()
  })

  for (const value of ["0", "true", ""]) {
    it(`does not throw for MA_REQUIRE_PLUGINS=${JSON.stringify(value)}`, () => {
      process.env.MA_REQUIRE_PLUGINS = value
      expect(siblingPluginOrSkip(ABSENT, { label: LABEL, root: ROOT })).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
    })
  }
})

describe("the import of sibling-repo.ts", () => {
  it("does not throw and does not warn, also with MA_REQUIRE_PLUGINS=1 and no checkout", async () => {
    // A child process: the env must be set before the module loads.
    const helper = join(import.meta.dir, "sibling-repo.ts")
    const script = `const m = await import(${JSON.stringify(helper)}); console.log(m.siblingRepoPresent(), m.siblingPluginPresent("ma-any-plugin"))`
    const p = Bun.spawn([process.execPath, "-e", script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        MA_REQUIRE_PLUGINS: "1",
        MA_PLUGINS_DIR: join(ROOT, "no-such-checkout"),
      },
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ])
    expect(stderr).toBe("")
    expect(stdout.trim()).toBe("false false")
    expect(exitCode).toBe(0)
  }, 30_000)
})
