/**
 * `keys.promote` in the CLI terminal config: the grammar, the empty value
 * that turns the key off, and the reject list. A rejected value gives one load
 * warning that names the value, and the default Ctrl+X.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { chordName, parseChordKey } from "../input/key-codec.ts"
import {
  DEFAULT_PROMOTE_KEY,
  loadCliUserConfig,
  loadTerminalConfig,
  parsePromoteKey,
  parseTerminalConfig,
  resolvePromoteKey,
} from "./terminal-config.ts"

describe("DEFAULT_PROMOTE_KEY", () => {
  it("is Ctrl+X", () => {
    expect(DEFAULT_PROMOTE_KEY).toEqual({
      modifier: "ctrl",
      letter: "x",
      name: "Ctrl+X",
      label: "ctrl+x",
    })
  })

  it("matches the codec for every encoding of the press", () => {
    for (const bytes of ["\x18", "\x1b[120;5u", "\x1b[120;5:1u", "\x1b[27;5;120~"]) {
      const chord = parseChordKey(bytes)
      expect(chord?.modifier).toBe(DEFAULT_PROMOTE_KEY.modifier)
      expect(chord?.letter).toBe(DEFAULT_PROMOTE_KEY.letter)
      expect(chordName(chord?.modifier ?? "ctrl", chord?.letter ?? "")).toBe(
        DEFAULT_PROMOTE_KEY.name,
      )
    }
  })
})

describe("parsePromoteKey grammar", () => {
  it("accepts ctrl+<letter> and alt+<letter>", () => {
    expect(parsePromoteKey("ctrl+x")).toEqual({ key: DEFAULT_PROMOTE_KEY })
    expect(parsePromoteKey("ctrl+y")).toEqual({
      key: { modifier: "ctrl", letter: "y", name: "Ctrl+Y", label: "ctrl+y" },
    })
    expect(parsePromoteKey("alt+x")).toEqual({
      key: { modifier: "alt", letter: "x", name: "Alt+X", label: "alt+x" },
    })
  })

  it("accepts the free letters of each modifier", () => {
    for (const letter of "fglnopxy") {
      const got = parsePromoteKey(`ctrl+${letter}`)
      expect(got.warning).toBeUndefined()
      expect(got.key?.letter).toBe(letter)
    }
    for (const letter of "acdeghijklnopqrstuvwxyz") {
      const got = parsePromoteKey(`alt+${letter}`)
      expect(got.warning).toBeUndefined()
      expect(got.key?.modifier).toBe("alt")
    }
  })

  it("turns the key off with an empty string, with no warning", () => {
    expect(parsePromoteKey("")).toEqual({ key: null })
  })

  it.each([
    ["upper case", "Ctrl+X"],
    ["upper-case letter", "ctrl+X"],
    ["spaces", " ctrl+x"],
    ["trailing space", "ctrl+x "],
    ["plus-only", "ctrl+"],
    ["no modifier", "x"],
    ["two modifiers", "ctrl+alt+x"],
    ["shift", "shift+x"],
    ["digit", "ctrl+1"],
    ["named key", "ctrl+space"],
    ["two letters", "ctrl+xy"],
    ["a chord of two keys", "ctrl+x ctrl+y"],
    ["text", "banana"],
  ])("rejects %s with one warning and the default", (_name, value) => {
    const got = parsePromoteKey(value)
    expect(got.key).toEqual(DEFAULT_PROMOTE_KEY)
    expect(got.warning).toContain(`keys.promote: "${value}"`)
    expect(got.warning).toContain(`Using "ctrl+x".`)
  })

  it.each([
    ["number", 5, "number"],
    ["boolean", true, "boolean"],
    ["null", null, "null"],
    ["array", ["ctrl+y"], "array"],
    ["object", { key: "ctrl+y" }, "object"],
  ])("rejects a %s value with a warning and the default", (_name, value, type) => {
    const got = parsePromoteKey(value)
    expect(got.key).toEqual(DEFAULT_PROMOTE_KEY)
    expect(got.warning).toBe(`keys.promote: expected a string, got ${type}. Using "ctrl+x".`)
  })
})

describe("parsePromoteKey reject list", () => {
  // One row per key that conflicts with a binding or a byte. Each gives a
  // warning that names the value, and falls back to Ctrl+X.
  const REJECTED: Array<[string, string]> = [
    ["ctrl+a", "line start"],
    ["ctrl+b", "tmux prefix"],
    ["ctrl+c", "abort and quit"],
    ["ctrl+d", "delete forward"],
    ["ctrl+e", "line end"],
    ["ctrl+h", "Backspace"],
    ["ctrl+i", "Tab"],
    ["ctrl+j", "Enter and Shift+Enter"],
    ["ctrl+k", "kill to line end"],
    ["ctrl+m", "Enter"],
    ["ctrl+q", "XON"],
    ["ctrl+r", "history search"],
    ["ctrl+s", "XOFF"],
    ["ctrl+u", "kill to line start"],
    ["ctrl+v", "clipboard paste"],
    ["ctrl+w", "delete word"],
    ["ctrl+z", "suspend"],
    ["alt+b", "word left"],
    ["alt+f", "word right"],
    ["alt+m", "apply mode"],
    ["ctrl+[", "Esc"],
    ["ctrl+\\", "show hidden"],
    ["esc", "Esc"],
    ["escape", "Esc"],
    ["enter", "Enter"],
    ["return", "Enter"],
    ["tab", "Tab"],
  ]

  it.each(REJECTED)("rejects %s (%s) with a warning that names the key", (value, reason) => {
    const got = parsePromoteKey(value)
    expect(got.key).toEqual(DEFAULT_PROMOTE_KEY)
    expect(got.warning).toContain(`keys.promote: "${value}" is already `)
    expect(got.warning).toContain(reason)
    expect(got.warning).toEndWith(`Using "ctrl+x".`)
  })

  it("never accepts a key whose legacy byte is another key", () => {
    // The bytes of Backspace, Tab, LF and CR are Ctrl+H, I, J and M.
    for (const letter of "hijm") {
      expect(parsePromoteKey(`ctrl+${letter}`).warning).toBeDefined()
      expect(parseChordKey(String.fromCharCode(letter.charCodeAt(0) - 0x60))).toBeNull()
    }
  })

  it("never accepts a Ctrl letter that the editor binds today", () => {
    // Byte path of `key-dispatch.ts`: a, c, d, e, k, r, u, v, w.
    for (const letter of "acdekruvw")
      expect(parsePromoteKey(`ctrl+${letter}`).warning).toBeDefined()
  })

  it("lets Ctrl+X, Ctrl+Y and the unbound Alt letters through", () => {
    expect(parsePromoteKey("ctrl+x").warning).toBeUndefined()
    expect(parsePromoteKey("ctrl+y").warning).toBeUndefined()
    expect(parsePromoteKey("alt+x").warning).toBeUndefined()
  })
})

describe("parseTerminalConfig keys.promote", () => {
  it("leaves keys and warnings out when the file has no keys", () => {
    const out = parseTerminalConfig({ spinner: "dots" })
    expect(out).toEqual({ spinner: "dots" })
    expect("keys" in out).toBe(false)
    expect("warnings" in out).toBe(false)
  })

  it("leaves them out for an empty keys object", () => {
    expect(parseTerminalConfig({ keys: {} })).toEqual({})
  })

  it("reads ctrl+y", () => {
    const out = parseTerminalConfig({ keys: { promote: "ctrl+y" } })
    expect(out.keys?.promote?.name).toBe("Ctrl+Y")
    expect(out.warnings).toBeUndefined()
  })

  it("reads an empty string as off (null), with no warning", () => {
    const out = parseTerminalConfig({ keys: { promote: "" } })
    expect(out.keys).toEqual({ promote: null })
    expect(out.warnings).toBeUndefined()
  })

  it("a rejected value gives the default key and one warning", () => {
    const out = parseTerminalConfig({ keys: { promote: "ctrl+c" } })
    expect(out.keys?.promote).toEqual(DEFAULT_PROMOTE_KEY)
    expect(out.warnings).toHaveLength(1)
    expect(out.warnings?.[0]).toContain(`"ctrl+c"`)
  })

  it("ignores a keys value that is not an object, with one warning", () => {
    for (const keys of ["ctrl+y", 5, ["ctrl+y"], null, true]) {
      const out = parseTerminalConfig({ keys })
      expect(out.keys).toBeUndefined()
      expect(out.warnings).toEqual(["keys: expected an object, ignored."])
    }
  })

  it("ignores unknown keys inside keys, with no warning", () => {
    const out = parseTerminalConfig({ keys: { other: "ctrl+y" } })
    expect(out).toEqual({})
  })

  it("keeps the other terminal keys when keys.promote is rejected", () => {
    const out = parseTerminalConfig({ header: false, keys: { promote: "tab" } })
    expect(out.header).toBe(false)
    expect(out.keys?.promote).toEqual(DEFAULT_PROMOTE_KEY)
    expect(out.warnings).toHaveLength(1)
  })
})

describe("resolvePromoteKey", () => {
  it("defaults to Ctrl+X when keys.promote is not set", () => {
    expect(resolvePromoteKey({})).toEqual(DEFAULT_PROMOTE_KEY)
    expect(resolvePromoteKey({ keys: {} })).toEqual(DEFAULT_PROMOTE_KEY)
  })

  it("returns the configured key", () => {
    expect(resolvePromoteKey(parseTerminalConfig({ keys: { promote: "ctrl+y" } }))?.name).toBe(
      "Ctrl+Y",
    )
  })

  it("returns null when the user turned the key off", () => {
    expect(resolvePromoteKey(parseTerminalConfig({ keys: { promote: "" } }))).toBeNull()
  })

  it("returns the default for a rejected value", () => {
    expect(resolvePromoteKey(parseTerminalConfig({ keys: { promote: "ctrl+j" } }))).toEqual(
      DEFAULT_PROMOTE_KEY,
    )
  })
})

describe("loadTerminalConfig keys.promote (config file)", () => {
  let dir: string
  let path: string
  const prevEnv = process.env.MINIMAL_AGENT_CONFIG

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cli-keys-cfg-"))
    path = join(dir, "config.json")
    process.env.MINIMAL_AGENT_CONFIG = path
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    if (prevEnv === undefined) delete process.env.MINIMAL_AGENT_CONFIG
    else process.env.MINIMAL_AGENT_CONFIG = prevEnv
  })

  it("has the default when the file is missing", () => {
    expect(resolvePromoteKey(loadTerminalConfig())).toEqual(DEFAULT_PROMOTE_KEY)
  })

  it("has the default when the file has no keys", () => {
    writeFileSync(path, JSON.stringify({ spinner: "dots" }))
    expect(resolvePromoteKey(loadTerminalConfig())).toEqual(DEFAULT_PROMOTE_KEY)
  })

  it("reads ctrl+y from JSONC", () => {
    writeFileSync(path, `{\n  // promote\n  "keys": { "promote": "ctrl+y" },\n}`)
    const cfg = loadTerminalConfig()
    expect(resolvePromoteKey(cfg)?.name).toBe("Ctrl+Y")
    expect(cfg.warnings).toBeUndefined()
  })

  it("reads the empty string as off", () => {
    writeFileSync(path, JSON.stringify({ keys: { promote: "" } }))
    expect(resolvePromoteKey(loadTerminalConfig())).toBeNull()
  })

  it("falls back to ctrl+x with a warning for a rejected key", () => {
    writeFileSync(path, JSON.stringify({ keys: { promote: "ctrl+z" } }))
    const cfg = loadTerminalConfig()
    expect(resolvePromoteKey(cfg)).toEqual(DEFAULT_PROMOTE_KEY)
    expect(cfg.warnings).toHaveLength(1)
    expect(cfg.warnings?.[0]).toContain(`"ctrl+z"`)
  })

  it("reaches the full CLI config with its warning", () => {
    writeFileSync(path, JSON.stringify({ model: "m", keys: { promote: "ctrl+b" } }))
    const cfg = loadCliUserConfig()
    expect(cfg.model).toBe("m")
    expect(resolvePromoteKey(cfg)).toEqual(DEFAULT_PROMOTE_KEY)
    expect(cfg.warnings?.[0]).toContain(`"ctrl+b"`)
  })
})
