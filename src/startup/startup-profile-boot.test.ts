import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { readStartupProfileFile } from "@minimal-agent/core/host/startup-profile"
import type {
  HostPolicySnapshot,
  StartupProfile,
} from "@minimal-agent/core/plugin-api/types/startup-profile"

import { parseCliOptions } from "../cli/parse-argv.ts"
import { resolvePluginPromptsForBoot } from "../cli/plugin-prompts-resolution.ts"
import { resolveSystemPromptOverridesForStartup } from "../cli/system-prompt-override-resolution.ts"
import { prepareEntrypointArgs } from "./entry-args.ts"
import {
  buildStartupProfile,
  hostPolicySnapshot,
  loadStartupProfileArg,
  resolveBootPluginOverrides,
  resolveNoAgentsMd,
  type StartupProfileInput,
  startupProfileArg,
  wireStartupProfile,
  writeLeadStartupProfile,
} from "./startup-profile-boot.ts"

const dirs: string[] = []
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "ma-startup-profile-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const BASE_INPUT: StartupProfileInput = {
  systemPrompt: {},
  noAgentsMd: false,
  pluginPrompts: { all: false, suppress: new Set(), keep: new Set() },
  plugins: { forceDisabled: new Set(), forceEnabled: new Set() },
  bare: false,
  tools: null,
}

const PROFILE: StartupProfile = {
  version: 1,
  systemPrompt: {
    instructions: { kind: "omit" },
    identity: { kind: "replace", text: "LEAD IDENTITY" },
  },
  noAgentsMd: true,
  pluginPrompts: { all: true, suppress: ["web"], keep: ["memory"] },
  plugins: { disable: ["foo"], enable: ["bar"] },
  bare: true,
  tools: { kind: "list", names: ["Grep", "Read"] },
}

function writeProfile(p: unknown = PROFILE): string {
  const path = join(tempDir(), "lead.profile.json")
  writeFileSync(path, typeof p === "string" ? p : JSON.stringify(p))
  return path
}

function loaded(p: StartupProfile = PROFILE) {
  return { path: "/x/lead.profile.json", profile: p }
}

const noFormatter = (raw: string): string[] => [raw]

describe("buildStartupProfile", () => {
  it("defaults give an empty, all-tools profile", () => {
    expect(buildStartupProfile(BASE_INPUT)).toEqual({
      version: 1,
      systemPrompt: {},
      noAgentsMd: false,
      pluginPrompts: { all: false, suppress: [], keep: [] },
      plugins: { disable: [], enable: [] },
      bare: false,
      tools: { kind: "all" },
    })
  })

  it("copies resolved system prompt parts and the unsafe switch", () => {
    const p = buildStartupProfile({
      ...BASE_INPUT,
      systemPrompt: {
        providerPreamble: { kind: "replace", text: "file contents" },
        unsafeProviderOverrides: true,
      },
    })
    expect(p.systemPrompt).toEqual({
      providerPreamble: { kind: "replace", text: "file contents" },
      unsafeProviderOverrides: true,
    })
  })

  it("stores override FILE CONTENTS, not the path", () => {
    const file = join(tempDir(), "instr.md")
    writeFileSync(file, "INSTRUCTIONS FROM FILE")
    const resolved = resolveSystemPromptOverridesForStartup({
      args: ["--system-instructions-file", file],
      env: {},
      config: {},
    })
    const p = buildStartupProfile({ ...BASE_INPUT, systemPrompt: resolved })
    expect(p.systemPrompt.instructions).toEqual({ kind: "replace", text: "INSTRUCTIONS FROM FILE" })
    expect(JSON.stringify(p)).not.toContain(file)
  })

  it("copies noAgentsMd and bare", () => {
    const p = buildStartupProfile({ ...BASE_INPUT, noAgentsMd: true, bare: true })
    expect(p.noAgentsMd).toBe(true)
    expect(p.bare).toBe(true)
  })

  it("copies plugin prompt suppression, sorted", () => {
    const p = buildStartupProfile({
      ...BASE_INPUT,
      pluginPrompts: { all: true, suppress: new Set(["b", "a"]), keep: new Set(["k"]) },
    })
    expect(p.pluginPrompts).toEqual({ all: true, suppress: ["a", "b"], keep: ["k"] })
  })

  it("copies plugin enable/disable sets, sorted", () => {
    const p = buildStartupProfile({
      ...BASE_INPUT,
      plugins: { forceDisabled: new Set(["z", "agents-md"]), forceEnabled: new Set(["dry-run"]) },
    })
    expect(p.plugins).toEqual({ disable: ["agents-md", "z"], enable: ["dry-run"] })
  })

  it("maps the tool policy", () => {
    expect(buildStartupProfile({ ...BASE_INPUT, tools: { kind: "deny-all" } }).tools).toEqual({
      kind: "none",
    })
    expect(
      buildStartupProfile({ ...BASE_INPUT, tools: { kind: "allow-list", tools: ["Read"] } }).tools,
    ).toEqual({ kind: "list", names: ["Read"] })
  })
})

describe("writeLeadStartupProfile", () => {
  it("writes <sessionsDir>/<sid>.profile.json that core parses back", () => {
    const dir = tempDir()
    const path = writeLeadStartupProfile(dir, "sid-1", PROFILE)
    expect(path).toBe(join(dir, "sid-1.profile.json"))
    expect(statSync(path).mode & 0o777).toBe(0o600)
    const back = readStartupProfileFile(path)
    expect(back.ok).toBe(true)
    if (back.ok) expect(back.value).toEqual(PROFILE)
  })
})

describe("wireStartupProfile", () => {
  function fakeLoader() {
    const calls: { profile?: unknown; policy?: () => HostPolicySnapshot | undefined } = {}
    const writes: string[] = []
    return {
      calls,
      writes,
      loader: {
        writeToolNames: () => [...writes],
        setStartupProfile: (v: unknown) => {
          calls.profile = v
        },
        setHostPolicySource: (src: () => HostPolicySnapshot | undefined) => {
          calls.policy = src
        },
      },
    }
  }
  const values = {
    noAgentsMd: true,
    pluginOverrides: { forceDisabled: new Set(["foo"]), forceEnabled: new Set<string>() },
    pluginPromptSuppression: { all: false, suppress: new Set<string>(), keep: new Set<string>() },
    opts: {
      systemPromptOverrides: {},
      bare: false,
      cliToolFilter: { kind: "deny-all" } as const,
      cacheAnchor: true,
      thinkingHistory: "keep" as const,
      subagentUnclampedTools: false,
    },
  }

  it("writes the profile and wires both ctx sources", () => {
    const home = tempDir()
    const f = fakeLoader()
    const out = wireStartupProfile(
      f.loader as never,
      null,
      () => {},
      { ...values, env: { MINIMAL_AGENT_HOME: home } },
      "sid-w",
    )
    expect(out?.path).toBe(join(home, "sessions", "sid-w.profile.json"))
    expect(f.calls.profile).toEqual(out)
    const written = JSON.parse(readFileSync(out!.path, "utf8"))
    expect(written.plugins.disable).toEqual(["foo"])
    // M3: the lead prompt-cache flags are in the profile, and core parses them back.
    expect(written.cacheAnchor).toBe(true)
    expect(written.thinkingHistory).toBe("keep")
    const back = readStartupProfileFile(out!.path)
    expect(back.ok && back.value.cacheAnchor).toBe(true)
    expect(back.ok && back.value.thinkingHistory).toBe("keep")
    expect(written.subagentUnclampedTools).toBe(false)
    expect(back.ok && back.value.subagentUnclampedTools).toBe(false)
    expect(f.calls.policy?.()).toEqual({
      activeModeId: null,
      modes: [],
      tools: { kind: "none" },
      writes: [],
    })
  })

  it("writes and reads subagentUnclampedTools=true", () => {
    const home = tempDir()
    const f = fakeLoader()
    const out = wireStartupProfile(
      f.loader as never,
      null,
      () => {},
      {
        ...values,
        opts: { ...values.opts, subagentUnclampedTools: true },
        env: { MINIMAL_AGENT_HOME: home },
      },
      "sid-unclamped",
    )
    const written = JSON.parse(readFileSync(out!.path, "utf8"))
    expect(written.subagentUnclampedTools).toBe(true)
    const back = readStartupProfileFile(out!.path)
    expect(back.ok && back.value.subagentUnclampedTools).toBe(true)
  })

  it("warns and clears ctx.startupProfile when the write fails", () => {
    const file = join(tempDir(), "not-a-dir")
    writeFileSync(file, "x")
    const f = fakeLoader()
    const warns: string[] = []
    const out = wireStartupProfile(
      f.loader as never,
      null,
      (src, msg) => warns.push(`${src}: ${msg}`),
      { ...values, env: { MINIMAL_AGENT_HOME: file } },
      "sid-w",
    )
    expect(out).toBeUndefined()
    expect(f.calls.profile).toBeUndefined()
    expect(warns.join("")).toContain("startup-profile")
    expect(f.calls.policy).toBeDefined()
  })

  it("reads the @writes members at each call, so a tool that registers late is in the snapshot", () => {
    const f = fakeLoader()
    const modes = { policySnapshot: (writes: readonly string[]) => ({ writes }) }
    wireStartupProfile(
      f.loader as never,
      modes as never,
      () => {},
      { ...values, env: { MINIMAL_AGENT_HOME: tempDir() } },
      "sid-writes",
    )
    expect(f.calls.policy?.()?.writes).toEqual([])
    f.writes.push("NotesAdd")
    expect(f.calls.policy?.()?.writes).toEqual(["NotesAdd"])
  })
})

describe("hostPolicySnapshot", () => {
  it("uses the ModeManager snapshot when there is one", () => {
    const snap: HostPolicySnapshot = { activeModeId: "ask", modes: [], tools: { kind: "all" } }
    expect(hostPolicySnapshot({ policySnapshot: () => snap }, null, [])).toBe(snap)
  })
  it("falls back to no mode and the CLI tool filter", () => {
    expect(hostPolicySnapshot(null, { kind: "allow-list", tools: ["Read"] }, ["NotesAdd"])).toEqual(
      {
        activeModeId: null,
        modes: [],
        tools: { kind: "list", names: ["Read"] },
        writes: ["NotesAdd"],
      },
    )
  })
})

describe("--startup-profile load", () => {
  it("reads the flag in both forms", () => {
    expect(startupProfileArg(["--startup-profile", "/a"])).toBe("/a")
    expect(startupProfileArg(["--startup-profile=/b"])).toBe("/b")
    expect(startupProfileArg(["-p", "x"])).toBeUndefined()
  })

  it("no flag is ok and undefined", () => {
    expect(loadStartupProfileArg([])).toEqual({ ok: true, value: undefined })
  })

  it("a valid file loads", () => {
    const path = writeProfile()
    expect(loadStartupProfileArg(["--startup-profile", path])).toEqual({
      ok: true,
      value: { path, profile: PROFILE },
    })
  })

  it("a missing file is a fatal line", () => {
    const path = join(tempDir(), "nope.json")
    expect(loadStartupProfileArg(["--startup-profile", path])).toEqual({
      ok: false,
      message: `fatal: startup profile ${path}: not-found`,
    })
  })

  it("bad JSON and a bad field are fatal lines", () => {
    const bad = writeProfile("{nope")
    const r1 = loadStartupProfileArg(["--startup-profile", bad])
    expect(r1).toEqual({ ok: false, message: `fatal: startup profile ${bad}: invalid-json` })
    const wrong = writeProfile({ ...PROFILE, bare: "yes" })
    const r2 = loadStartupProfileArg(["--startup-profile", wrong])
    expect(r2).toEqual({
      ok: false,
      message: `fatal: startup profile ${wrong}: invalid-field bare`,
    })
  })

  it("the entry point exits 2 and prints the fatal line", () => {
    const path = join(tempDir(), "missing.profile.json")
    const writes: string[] = []
    let code: number | undefined
    try {
      prepareEntrypointArgs({
        rawArgv: ["--startup-profile", path, "hi"],
        env: {},
        cwd: tempDir(),
        stderr: { write: (s: string) => (writes.push(s), true) as unknown as boolean },
        exit: (c: number): never => {
          code = c
          throw new Error("exit")
        },
      })
    } catch (e) {
      if (code === undefined) throw e
    }
    expect(code).toBe(2)
    expect(writes.join("")).toBe(`fatal: startup profile ${path}: not-found\n`)
  })
})

describe("child tier precedence", () => {
  it("system prompt: profile beats env, CLI beats profile", () => {
    const env = {
      MINIMAL_AGENT_SYSTEM_INSTRUCTIONS: "ENV INSTR",
      MINIMAL_AGENT_SYSTEM_IDENTITY: "ENV ID",
    }
    const fromProfile = resolveSystemPromptOverridesForStartup({
      args: [],
      env,
      config: {},
      profile: PROFILE.systemPrompt,
    })
    expect(fromProfile).toEqual({
      instructions: { kind: "omit" },
      identity: { kind: "replace", text: "LEAD IDENTITY" },
    })
    const withCli = resolveSystemPromptOverridesForStartup({
      args: ["--system-instructions", "CLI INSTR"],
      env,
      config: {},
      profile: PROFILE.systemPrompt,
    })
    expect(withCli.instructions).toEqual({ kind: "replace", text: "CLI INSTR" })
    expect(withCli.identity).toEqual({ kind: "replace", text: "LEAD IDENTITY" })
  })

  it("noAgentsMd: profile false beats env 1, CLI flag beats profile", () => {
    const off = loaded({ ...PROFILE, noAgentsMd: false })
    expect(resolveNoAgentsMd([], { MINIMAL_AGENT_NO_AGENTS_MD: "1" }, off)).toBe(false)
    expect(resolveNoAgentsMd(["--no-agents"], {}, off)).toBe(true)
    expect(resolveNoAgentsMd([], { MINIMAL_AGENT_NO_AGENTS_MD: "1" }, undefined)).toBe(true)
  })

  it("plugin prompts: profile replaces env, CLI tier still wins", () => {
    const env = { MINIMAL_AGENT_PLUGIN_PROMPTS: "0" }
    const s = resolvePluginPromptsForBoot([], env, () => {}, PROFILE.pluginPrompts)
    expect(s.all).toBe(true)
    expect([...s.suppress]).toEqual(["web"])
    expect([...s.keep]).toEqual(["memory"])
    const cli = resolvePluginPromptsForBoot(
      ["--plugin-prompts", "--plugin-prompts-for", "web"],
      env,
      () => {},
      PROFILE.pluginPrompts,
    )
    expect(cli.all).toBe(false)
    expect(cli.keep.has("web")).toBe(true)
    expect(cli.suppress.has("web")).toBe(false)
  })

  it("plugins: profile replaces env and config, CLI tier still wins", () => {
    const env = { MINIMAL_AGENT_DISABLE_PLUGINS: "envoff", MINIMAL_AGENT_ENABLE_PLUGINS: "foo" }
    const config = () => ({ forceDisabled: new Set(["cfgoff"]), forceEnabled: new Set<string>() })
    const r = resolveBootPluginOverrides(loaded(), env, { disable: [], enable: [] }, config)
    expect([...r.forceDisabled]).toEqual(["foo"])
    expect([...r.forceEnabled]).toEqual(["bar"])
    const cli = resolveBootPluginOverrides(
      loaded(),
      env,
      { disable: ["intercom", "bar"], enable: ["foo"] },
      config,
    )
    expect(cli.forceDisabled.has("intercom")).toBe(true)
    expect(cli.forceDisabled.has("bar")).toBe(true)
    expect(cli.forceEnabled.has("foo")).toBe(true)
    expect(cli.forceDisabled.has("foo")).toBe(false)
    const noProfile = resolveBootPluginOverrides(
      undefined,
      env,
      { disable: [], enable: [] },
      config,
    )
    expect(noProfile.forceDisabled.has("envoff")).toBe(true)
    expect(noProfile.forceDisabled.has("cfgoff")).toBe(true)
  })

  it("bare and tools: profile applies, CLI tool flags win", () => {
    const opts = parseCliOptions([], {}, {}, noFormatter, {}, loaded())
    expect(opts.bare).toBe(true)
    expect(opts.cliToolFilter).toEqual({ kind: "allow-list", tools: ["Grep", "Read"] })
    expect(opts.startupProfile).toEqual(loaded())
    const cli = parseCliOptions(["--tools", "Bash"], {}, {}, noFormatter, {}, loaded())
    expect(cli.cliToolFilter).toEqual({ kind: "allow-list", tools: ["Bash"] })
    const none = parseCliOptions(["--no-tools"], {}, {}, noFormatter, {}, loaded())
    expect(none.cliToolFilter).toEqual({ kind: "deny-all" })
    const all = parseCliOptions([], {}, {}, noFormatter, {}, undefined)
    expect(all.cliToolFilter).toBeNull()
    expect(all.bare).toBe(false)
  })

  it("cache flags (M3): profile beats env and config, CLI beats profile", () => {
    const lead = loaded({ ...PROFILE, cacheAnchor: true, thinkingHistory: "keep" })
    const env = { MINIMAL_AGENT_CACHE_ANCHOR: "0", MINIMAL_AGENT_THINKING_HISTORY: "strip" }
    const cfg = { cacheAnchor: false, thinkingHistory: "strip" as const }
    const child = parseCliOptions([], cfg, env, noFormatter, {}, lead)
    expect(child.cacheAnchor).toBe(true)
    expect(child.thinkingHistory).toBe("keep")
    const cli = parseCliOptions(
      ["--no-cache-anchor", "--thinking-history", "strip"],
      cfg,
      env,
      noFormatter,
      {},
      lead,
    )
    expect(cli.cacheAnchor).toBe(false)
    expect(cli.thinkingHistory).toBe("strip")
    // An older profile without the fields: env and config decide, as before.
    const old = parseCliOptions(
      [],
      {},
      { MINIMAL_AGENT_CACHE_ANCHOR: "1" },
      noFormatter,
      {},
      loaded(),
    )
    expect(old.cacheAnchor).toBe(true)
    expect(old.thinkingHistory).toBe("strip")
    // The anchor is ON by default. An older profile with no env and no config gets it.
    expect(parseCliOptions([], {}, {}, noFormatter, {}, loaded()).cacheAnchor).toBe(true)
  })

  it("a child inherits an explicit anchor off from the lead (default ON)", () => {
    const home = tempDir()
    const env = { MINIMAL_AGENT_HOME: home }
    // Each off switch of the lead resolves to false and the profile keeps it.
    const leads = [
      parseCliOptions(["--no-cache-anchor"], {}, {}, noFormatter),
      parseCliOptions([], {}, { MINIMAL_AGENT_CACHE_ANCHOR: "0" }, noFormatter),
      parseCliOptions([], { cacheAnchor: false }, {}, noFormatter),
    ]
    leads.forEach((lead, i) => {
      expect(lead.cacheAnchor).toBe(false)
      const out = wireStartupProfile(
        { setHostPolicySource: () => {}, setStartupProfile: () => {} } as never,
        null,
        () => {},
        {
          env,
          opts: {
            systemPromptOverrides: {},
            bare: false,
            cliToolFilter: null,
            cacheAnchor: lead.cacheAnchor,
            thinkingHistory: lead.thinkingHistory,
            subagentUnclampedTools: lead.subagentUnclampedTools,
          },
          noAgentsMd: false,
          pluginOverrides: { forceDisabled: new Set<string>(), forceEnabled: new Set<string>() },
          pluginPromptSuppression: {
            all: false,
            suppress: new Set<string>(),
            keep: new Set<string>(),
          },
        },
        `sid-off-${i}`,
      )
      const back = readStartupProfileFile(out!.path)
      expect(back.ok && back.value.cacheAnchor).toBe(false)
      if (!back.ok) return
      // The child has no env and no config: without the profile it would be ON.
      const child = parseCliOptions([], {}, {}, noFormatter, {}, loaded(back.value))
      expect(child.cacheAnchor).toBe(false)
      expect(child.thinkingHistory).toBe("strip")
    })
  })

  it("subagentUnclampedTools round-trips through wireStartupProfile from CLI, env, and config", () => {
    const home = tempDir()
    const env = { MINIMAL_AGENT_HOME: home }
    const cases: Array<{ label: string; lead: ReturnType<typeof parseCliOptions>; want: boolean }> =
      [
        {
          label: "cli-on",
          lead: parseCliOptions(["--subagent-unclamped-tools"], {}, {}, noFormatter),
          want: true,
        },
        {
          label: "cli-off",
          lead: parseCliOptions(
            ["--no-subagent-unclamped-tools"],
            { subagentUnclampedTools: true },
            { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "1" },
            noFormatter,
          ),
          want: false,
        },
        {
          label: "env-on",
          lead: parseCliOptions(
            [],
            {},
            { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "1" },
            noFormatter,
          ),
          want: true,
        },
        {
          label: "env-off",
          lead: parseCliOptions(
            [],
            { subagentUnclampedTools: true },
            { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "0" },
            noFormatter,
          ),
          want: false,
        },
        {
          label: "cfg-on",
          lead: parseCliOptions([], { subagentUnclampedTools: true }, {}, noFormatter),
          want: true,
        },
        {
          label: "cfg-off",
          lead: parseCliOptions([], { subagentUnclampedTools: false }, {}, noFormatter),
          want: false,
        },
      ]
    for (const c of cases) {
      expect(c.lead.subagentUnclampedTools).toBe(c.want)
      const out = wireStartupProfile(
        { setHostPolicySource: () => {}, setStartupProfile: () => {} } as never,
        null,
        () => {},
        {
          env,
          opts: {
            systemPromptOverrides: {},
            bare: false,
            cliToolFilter: null,
            cacheAnchor: c.lead.cacheAnchor,
            thinkingHistory: c.lead.thinkingHistory,
            subagentUnclampedTools: c.lead.subagentUnclampedTools,
          },
          noAgentsMd: false,
          pluginOverrides: { forceDisabled: new Set<string>(), forceEnabled: new Set<string>() },
          pluginPromptSuppression: {
            all: false,
            suppress: new Set<string>(),
            keep: new Set<string>(),
          },
        },
        `sid-unclamped-${c.label}`,
      )
      const back = readStartupProfileFile(out!.path)
      expect(back.ok && back.value.subagentUnclampedTools).toBe(c.want)
      if (!back.ok) continue
      const oppositeEnv = { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: c.want ? "0" : "1" }
      const child = parseCliOptions(
        [],
        { subagentUnclampedTools: !c.want },
        oppositeEnv,
        noFormatter,
        {},
        loaded(back.value),
      )
      expect(child.subagentUnclampedTools).toBe(c.want)
    }
    // Backward compat: an older profile lacking subagentUnclampedTools falls back to env/config.
    expect(
      parseCliOptions(
        [],
        {},
        { MINIMAL_AGENT_SUBAGENT_UNCLAMPED_TOOLS: "1" },
        noFormatter,
        {},
        loaded(),
      ).subagentUnclampedTools,
    ).toBe(true)
    expect(parseCliOptions([], {}, {}, noFormatter, {}, loaded()).subagentUnclampedTools).toBe(
      false,
    )
  })

  it("the entry point threads a valid profile into opts", () => {
    const path = writeProfile()
    const prepared = prepareEntrypointArgs({
      rawArgv: ["--startup-profile", path, "hi"],
      env: {},
      cwd: tempDir(),
      stderr: { write: () => true },
      exit: (c: number): never => {
        throw new Error(`exit ${c}`)
      },
    })
    expect(prepared.opts.startupProfile).toEqual({ path, profile: PROFILE })
    expect(prepared.opts.systemPromptOverrides.instructions).toEqual({ kind: "omit" })
    expect(prepared.opts.bare).toBe(true)
  })
})
