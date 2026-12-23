/**
 * Trust for project plugins at CLI startup (umbrella todo 001).
 *
 * Plugins in `<cwd>/.agents/minimal-agent/plugins` are code from the folder
 * where the CLI starts. Core decides if the user approved them
 * (`gateProjectPlugins`). This module gives each CLI route its roots:
 *
 * - The REPL on a terminal asks the user ({@link askForProjectPlugins}).
 * - Each other route cannot ask. It skips the plugins and writes one line
 *   to stderr ({@link trustedPluginRoots}).
 *
 * `--trust-project-plugins` trusts them for one run. It puts the real path of
 * the project root in `MINIMAL_AGENT_TRUST_PROJECT_PLUGINS`, so a child in a
 * different project does not get the trust. The value `1` has no such limit.
 * A sub-agent gets no special rule: it reads the same approval file, and it
 * inherits the env value.
 *
 * @module startup/project-plugin-trust
 */

import { join } from "node:path"

import {
  approveProjectPlugins,
  type BlockedProjectPlugins,
  gateProjectPlugins,
  type PluginRoots,
  type ProjectTrustResult,
  projectTrustValue,
  TRUST_PROJECT_PLUGINS_ENV,
} from "@minimal-agent/core/host-kit/plugin-loader"

import {
  projectPluginsSkippedLine,
  renderProjectPluginsIntro,
  renderProjectPluginsQuestion,
  renderProjectPluginsResult,
} from "../ui/chrome/project-plugin-prompt.ts"
import { type CommandOutput, writeCommandRows } from "../ui/command-output.ts"

import { readSingleLineFromStdin } from "./auth-prompt.ts"
import { errorText } from "./core-text.ts"
import { PROJECT_PLUGINS_SUBDIR } from "./plugin-roots.ts"

type Env = Record<string, string | undefined>

/** Apply `--trust-project-plugins`: trust the project root of `cwd` in `env`. */
export function trustProjectOf(cwd: string, env: Env): void {
  // `1` is already wider.
  if (env[TRUST_PROJECT_PLUGINS_ENV] === "1") return
  env[TRUST_PROJECT_PLUGINS_ENV] = projectTrustValue(join(cwd, PROJECT_PLUGINS_SUBDIR))
}

/** Check the project roots. No question and no output. */
export function checkProjectPlugins(
  roots: PluginRoots,
  env: Env,
  agentHome: string | undefined,
): ProjectTrustResult {
  return gateProjectPlugins(roots, { agentHome, trust: env[TRUST_PROJECT_PLUGINS_ENV] })
}

/**
 * The roots for a route that cannot ask. It writes one stderr line for each
 * project root that it skips.
 */
export function trustedPluginRoots(
  roots: PluginRoots,
  env: Env,
  agentHome: string | undefined,
  output: CommandOutput = process.stderr,
): PluginRoots {
  const result = checkProjectPlugins(roots, env, agentHome)
  for (const blocked of result.blocked) output.write(`${projectPluginsSkippedLine(blocked)}\n`)
  return result.roots
}

/** Inputs for {@link askForProjectPlugins}. */
export interface AskForProjectPluginsInput {
  readonly roots: PluginRoots
  readonly env: Env
  readonly agentHome: string | undefined
  /** True only for the REPL with a terminal on stdin and stdout. */
  readonly interactive: boolean
  /** Read one answer. Default: a line from stdin. */
  readonly ask?: (question: string) => Promise<string>
  readonly output?: CommandOutput
}

/**
 * The roots for a session. On a terminal it asks for each project root that
 * is not approved. Only `y` or `yes` approves. Each other answer, also an
 * empty one, skips the plugins for this run, and the next start asks again.
 */
export async function askForProjectPlugins(input: AskForProjectPluginsInput): Promise<PluginRoots> {
  const { roots, env, agentHome, interactive } = input
  const output = input.output ?? process.stderr
  if (!interactive || !agentHome) return trustedPluginRoots(roots, env, agentHome, output)

  const ask = input.ask ?? ((q: string) => readSingleLineFromStdin(q, process.stdin, output))
  const first = checkProjectPlugins(roots, env, agentHome)
  if (first.blocked.length === 0) return first.roots
  for (const blocked of first.blocked) await askForRoot(blocked, agentHome, ask, output)
  // Check again: a file that changed after the question stays blocked.
  return trustedPluginRoots(roots, env, agentHome, output)
}

async function askForRoot(
  blocked: BlockedProjectPlugins,
  agentHome: string,
  ask: (question: string) => Promise<string>,
  output: CommandOutput,
): Promise<void> {
  // This root cannot be approved. The caller writes the skip line.
  if (blocked.hash === undefined) return
  writeCommandRows(renderProjectPluginsIntro(blocked), output)
  const answer = await ask(renderProjectPluginsQuestion())
  if (!/^y(es)?$/i.test(answer.trim())) {
    writeCommandRows(renderProjectPluginsResult("skipped"), output)
    return
  }
  try {
    approveProjectPlugins(agentHome, blocked)
    writeCommandRows(renderProjectPluginsResult("approved"), output)
  } catch (error) {
    writeCommandRows(renderProjectPluginsResult("failed", errorText(error)), output)
  }
}
