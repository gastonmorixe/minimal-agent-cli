// Wave G test support: several integration tests exercise plugins that have
// been physically moved to the sibling plugins checkout (`MA_PLUGINS_DIR`, else
// `../minimal-agent-plugins/`). When that checkout is absent (a fresh clone,
// contributors who have not cloned the sibling), those tests cannot run, and
// they SKIP. Exception: the text fixtures. `text-fixture-providers.ts` FAILS
// at load instead of skipping when `textFixturesRequired()` is true
// (`MINIMAL_AGENT_REQUIRE_TEXT_FIXTURES=1`, or `CI` set), so CI cannot skip
// the text tests silently.
//
// Use with bun:test `describe.skipIf(!siblingPluginPresent("ma-foo-plugin"))`.
//
// `siblingPluginOrSkip` is the strict form. It obeys `MA_REQUIRE_PLUGINS=1`:
// a missing plugin then fails the test file. This module has no warning and
// no throw at import. Three helper modules use the soft checks above with a
// fallback, and a throw at import would break each test file that loads them.

import { existsSync } from "node:fs"
import { join, resolve } from "node:path"

/**
 * Absolute path to the plugins checkout. `MA_PLUGINS_DIR` (absolute, or
 * relative to the cwd) wins, used as is. An empty `MA_PLUGINS_DIR` counts as
 * unset (same rule as `scripts/compile.ts`). Else the sibling
 * `../minimal-agent-plugins/`, resolved relative to the repo root (two levels
 * up from `src/test-utils/`).
 */
export const SIBLING_REPO_ROOT: string = process.env.MA_PLUGINS_DIR
  ? resolve(process.env.MA_PLUGINS_DIR)
  : resolve(import.meta.dirname, "..", "..", "..", "minimal-agent-plugins")

/** True when the plugins checkout exists at {@link SIBLING_REPO_ROOT}. */
export function siblingRepoPresent(): boolean {
  return existsSync(SIBLING_REPO_ROOT)
}

/**
 * True when a specific migrated plugin is present in the sibling repo. `dir` is
 * the plugin's directory name (e.g. `ma-file-lock-plugin`). Checks for the dir
 * itself so both manifest plugins and provider (`provider.json`) plugins pass.
 */
export function siblingPluginPresent(dir: string): boolean {
  return existsSync(join(SIBLING_REPO_ROOT, dir))
}

/** Options of {@link siblingPluginOrSkip}. */
export interface SiblingPluginOrSkipOptions {
  /** The name of the test block. The warning and the error show it. */
  label: string
  /**
   * The plugins checkout to look in. Default: {@link SIBLING_REPO_ROOT}. Give
   * the checkout next to the cli repo when the child process of the test does
   * not follow `MA_PLUGINS_DIR`.
   */
  root?: string
  /** A file in the plugin dir that must exist, for example `provider.json`. */
  file?: string
}

/**
 * Guard for a test block that needs one plugin. Use the result with
 * `describe.skipIf(!siblingPluginOrSkip(...))`.
 *
 * The path is `<root>/<dir>`, or `<root>/<dir>/<file>` with `opts.file`.
 * When the path exists, the function returns true and prints nothing.
 *
 * When the path is absent, the result depends on `MA_REQUIRE_PLUGINS`. The
 * function reads it at each call, not at import. With the exact value `1`
 * (the umbrella CI sets it) the function throws, so the gate cannot skip the
 * block. With each other value the function prints one warning line and
 * returns false. A skip is then visible in the test output.
 *
 * @param dir - The directory name of the plugin, for example `ma-foo-plugin`.
 * @param opts - The label of the test block, and an optional root and file.
 * @returns True when the path exists. False when the block must skip.
 * @throws Error when the path is absent and `MA_REQUIRE_PLUGINS` is `1`.
 */
export function siblingPluginOrSkip(dir: string, opts: SiblingPluginOrSkipOptions): boolean {
  const root = opts.root ?? SIBLING_REPO_ROOT
  const path = opts.file ? join(root, dir, opts.file) : join(root, dir)
  if (existsSync(path)) return true
  if (process.env.MA_REQUIRE_PLUGINS === "1") {
    throw new Error(
      `[sibling-plugins] MA_REQUIRE_PLUGINS=1 and ${path} is missing. ${opts.label} needs it.`,
    )
  }
  console.warn(
    `[sibling-plugins] SKIP ${opts.label}: ${path} is missing. Clone minimal-agent-plugins next to this repo.`,
  )
  return false
}
