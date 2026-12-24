/** The `proxy` row of the startup banner: shown, and with no secret. */

import { afterEach, describe, expect, it } from "bun:test"
import type { ProxySpeedupConfig } from "@minimal-agent/core/plugin-api/llm/delta-proxy"
import { stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"

import { setStartupTreeVisible } from "../ui/startup/tree.ts"
import { printStartupConfigRows } from "./startup-rows.ts"

afterEach(() => setStartupTreeVisible(false))

function bannerText(proxySpeedup?: ProxySpeedupConfig): string {
  setStartupTreeVisible(true)
  const rows: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    rows.push(args.map(String).join(" "))
  }
  try {
    printStartupConfigRows("beta", {
      selectedModel: "m1",
      speedFast: false,
      serviceTier: undefined,
      thinkingDisplay: undefined,
      effort: undefined,
      effortSource: undefined,
      cacheTtl: "5m",
      cacheTtlSource: "default",
      proxySpeedup,
    })
  } finally {
    console.error = original
  }
  return stripAnsi(rows.join("\n"))
}

describe("startup proxy row", () => {
  it("shows the endpoint, and upstream=auto with no override", () => {
    const text = bannerText({ endpoint: "https://delta.example.com/p", key: "sk-delta-secret" })
    expect(text).toMatch(/proxy\s+https:\/\/delta\.example\.com\/p \(upstream=auto\)/)
    expect(text).not.toContain("sk-delta-secret")
  })

  it("cuts userinfo, query and fragment from both URLs", () => {
    const text = bannerText({
      endpoint: "https://user:pw1@delta.example.com/p?token=pw2#pw3",
      key: "sk-delta-secret",
      upstream: "https://user:pw4@up.example.com/v1?key=pw5",
    })
    expect(text).toContain("https://delta.example.com/p (upstream=https://up.example.com/v1)")
    expect(text).not.toMatch(/pw\d|sk-delta-secret/)
  })

  it("prints no proxy row without a native proxy", () => {
    expect(bannerText()).not.toContain("proxy")
  })
})
