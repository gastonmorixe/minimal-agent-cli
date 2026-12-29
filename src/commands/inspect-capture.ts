import { lstatSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { RequestSnapshot } from "@minimal-agent/core/host/request-inspector"
import { inspectSessionArtifacts } from "@minimal-agent/core/host/session-artifacts"

type Capture = Pick<RequestSnapshot, "system" | "tools"> & { ts: number }
type Fields = Record<string, unknown>
const META = "-01-req-meta.json"
const CREDENTIAL =
  /\bbearer\s+\S+|\bbasic\s+[\w+/]{12,}={0,2}|(?:authorization|cookie|api[ _-]?key|password|secret|token)["']?\s*[:=]|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ|AIza)[\w.-]{4,}|BEGIN [^\n]{0,32}PRIVATE KEY|:\/\/[^\s/]+@/i

function object(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !CREDENTIAL.test(value)
}

function json(path: string): Fields | undefined {
  try {
    if (!lstatSync(path).isFile()) return undefined
    const data: unknown = JSON.parse(readFileSync(path, "utf8"))
    return object(data) ? data : undefined
  } catch {
    return undefined
  }
}

// Copy structural schema fields only. Defaults, examples and extensions can hold secrets.
function schema(node: Fields, depth = 0): Fields {
  const result: Fields = {}
  if (depth > 8) return result
  if (text(node.type)) result.type = node.type
  if (text(node.description)) result.description = node.description
  if (typeof node.additionalProperties === "boolean")
    result.additionalProperties = node.additionalProperties
  if (object(node.items)) result.items = schema(node.items, depth + 1)
  if (object(node.properties)) {
    const properties = Object.fromEntries(
      Object.entries(node.properties).flatMap(([name, value]) =>
        text(name) && object(value) ? [[name, schema(value, depth + 1)]] : [],
      ),
    )
    result.properties = properties
    if (Array.isArray(node.required)) {
      result.required = node.required.filter((key) => text(key) && Object.hasOwn(properties, key))
    }
  }
  return result
}

function toolsFrom(raw: unknown, responses: boolean): Capture["tools"] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((tool) => {
    if (!object(tool) || !text(tool.name) || (responses && tool.type !== "function")) return []
    const input = responses ? tool.parameters : tool.input_schema
    if (!object(input)) return []
    return [
      {
        name: tool.name,
        ...(text(tool.description) ? { description: tool.description } : {}),
        input_schema: schema(input),
      },
    ]
  })
}

function systemFrom(raw: unknown): Capture["system"] {
  if (text(raw)) return [{ type: "text", text: raw }]
  if (!Array.isArray(raw)) return []
  return raw.flatMap((block) => {
    if (!object(block) || !text(block.text)) return []
    if (block.type !== "text" && block.type !== "input_text") return []
    const prompt = { type: "text" as const, text: block.text }
    const cache = block.cache_control
    if (!object(cache) || cache.type !== "ephemeral") return [prompt]
    const cache_control: Capture["system"][number]["cache_control"] = {
      type: "ephemeral",
      ...(cache.ttl === "5m" || cache.ttl === "1h" ? { ttl: cache.ttl } : {}),
      ...(cache.scope === "global" ? { scope: "global" } : {}),
    }
    return [{ ...prompt, cache_control }]
  })
}

function conversation(body: Fields, responses: boolean, ts: number): Capture | undefined {
  const purpose = body.requestType ?? body.request_type ?? body.purpose
  if (purpose !== undefined && purpose !== "conversation") return undefined
  const input = responses ? body.input : body.messages
  const items = Array.isArray(input) ? input.filter(object) : []
  const user = items.some(
    (item) => item.role === "user" || (responses && item.type === "function_call_output"),
  )
  if (!user && !(responses && text(input))) return undefined
  const tools = toolsFrom(body.tools, responses)
  // Side requests (titles and summaries) can use the same endpoint and model.
  if (!tools.length && !purpose && !items.some((item) => item.role === "assistant"))
    return undefined
  const first = items[0]
  const prefix = first?.role === "developer" || first?.role === "system" ? first.content : undefined
  const system = systemFrom(responses ? (body.instructions ?? prefix) : body.system)
  return system.length || tools.length ? { ts, system, tools } : undefined
}

/**
 * Read the latest matching prompt and tool definitions. Never replay a wire request.
 *
 * @param sid - Session id.
 * @param sessionsDir - Session store directory.
 * @param since - Inclusive lower bound in epoch milliseconds.
 * @param until - Inclusive upper bound in epoch milliseconds.
 * @param model - Exact wire model id, if known.
 * @returns Safe request fields, or undefined when no recording matches.
 */
export function readInspectCapture(
  sid: string,
  sessionsDir: string,
  since: number,
  until: number,
  model: string | undefined,
): Capture | undefined {
  let latest: Capture | undefined
  const { artifacts } = inspectSessionArtifacts(sid, { sessionsDir })
  for (const { kind, path, status } of artifacts) {
    if (kind !== "network" || status !== "present") continue
    try {
      if (!lstatSync(path).isDirectory()) continue
      for (const name of readdirSync(path).sort().reverse()) {
        if (!name.endsWith(META)) continue
        const meta = json(join(path, name))
        if (!meta || typeof meta.timestamp !== "string" || meta.method !== "POST") continue
        const ts = Date.parse(meta.timestamp)
        if (!(since <= ts && ts <= until) || (latest && ts <= latest.ts)) continue
        const url = typeof meta.url === "string" ? URL.parse(meta.url) : null
        const endpoint = url?.pathname.match(/\/(messages|responses)\/?$/)?.[1]
        if (!endpoint) continue
        const body = json(join(path, `${name.slice(0, -META.length)}-02-req-body.txt`))
        if (!body || (model !== undefined && body.model !== model)) continue
        latest = conversation(body, endpoint === "responses", ts) ?? latest
      }
    } catch {
      // A recording directory can disappear between inventory and inspection.
    }
  }
  return latest
}
