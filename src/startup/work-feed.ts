/**
 * The work feed: tells plugins when the agent works (`work.didChange`).
 *
 * The live REPL brackets each turn and each compact with the editor signals
 * `notifyTurnStart` and `notifyTurnEnd`. The start comes before the
 * `turn.willStart` hooks, and the end comes on each path: a normal end, a
 * halt, an abort, and a throw. So the feed wraps these two methods on the
 * editor instance, and needs no change in the REPL loop.
 *
 * 1. Each wrapper calls the original method, then the feed. The feed never
 *    throws.
 * 2. The feed counts starts and ends. It emits `active` on 0 to 1 and `idle`
 *    on 1 to 0. An extra end does nothing.
 * 3. Core can hold a compact when the count is 0 (a request that waited for
 *    the turn end). Then the `idle` waits for the end of that compact. Work
 *    that starts before that `idle` continues the same work: no second
 *    `active`, and the same `workId`.
 * 4. The dispose function emits `idle` for open work and restores the editor.
 *
 * @module startup/work-feed
 */

import type { WorkDidChangePayload } from "@minimal-agent/core/plugin-api/types/plugin"

/** What {@link attachWorkFeed} needs. */
export interface WorkFeedDeps {
  /** The editor that the live REPL tells about each start and end. */
  editor: { notifyTurnStart(): void; notifyTurnEnd(): void }
  /** Send one event, for example on the hook bus. */
  emit: (payload: WorkDidChangePayload) => void
  /** The live core, or null when there is none. */
  core: () => { readonly compacting: boolean; whenCompactIdle(): Promise<void> } | null
  /** The session id, or null when there is none. */
  sid: () => string | null
}

/** The result of `read`, or `fallback` when it throws. */
function safely<T>(read: () => T, fallback: T): T {
  try {
    return read()
  } catch {
    return fallback
  }
}

/**
 * Wrap the two turn methods on this editor instance and emit `work.didChange`.
 *
 * @param deps - The editor, the event sink, the core and the session id.
 * @returns A function that emits `idle` for open work and restores the two
 *   methods. A second call does nothing.
 */
export function attachWorkFeed(deps: WorkFeedDeps): () => void {
  const { editor } = deps
  let count = 0
  let lastId = 0
  /** The id of the work that has an `active` and no `idle` yet, or null. */
  let openId: number | null = null
  let disposed = false

  const send = (state: WorkDidChangePayload["state"], workId: number): void => {
    safely(() => deps.emit({ sid: safely(deps.sid, null), state, workId }), undefined)
  }
  const finish = (): void => {
    if (openId === null) return
    const workId = openId
    openId = null
    send("idle", workId)
  }
  /** The end of the compact that core holds now, or null. */
  const heldCompact = (): Promise<void> | null =>
    safely(() => {
      const core = deps.core()
      return core?.compacting ? core.whenCompactIdle() : null
    }, null)

  const started = (): void => {
    if (disposed) return
    count++
    if (openId !== null) return
    openId = ++lastId
    send("active", openId)
  }
  const ended = (): void => {
    if (disposed || count === 0) return
    count--
    if (count > 0) return
    const held = heldCompact()
    if (held === null) return finish()
    const workId = openId
    // The id check: this wait can end late, when other work is open.
    const settle = (): void => {
      if (count === 0 && openId === workId) finish()
    }
    held.then(settle, settle)
  }

  const restoreStart = wrap(editor, "notifyTurnStart", started)
  const restoreEnd = wrap(editor, "notifyTurnEnd", ended)
  return () => {
    if (disposed) return
    disposed = true
    restoreStart()
    restoreEnd()
    finish()
  }
}

/** Run `after` behind each call of one method of this instance. Returns the restore function. */
function wrap(
  editor: WorkFeedDeps["editor"],
  name: "notifyTurnStart" | "notifyTurnEnd",
  after: () => void,
): () => void {
  const own = Object.hasOwn(editor, name)
  const original = editor[name]
  const wrapper = (): void => {
    try {
      original.call(editor)
    } finally {
      after()
    }
  }
  editor[name] = wrapper
  return () => {
    // Another wrapper came later. It calls this one, so keep the chain.
    if (editor[name] !== wrapper) return
    if (own) editor[name] = original
    else Reflect.deleteProperty(editor, name)
  }
}
