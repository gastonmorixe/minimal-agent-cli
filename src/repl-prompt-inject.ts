import type { InjectMeta, SubmitLine } from "./commands/dispatch-submit.ts"
import type { ReplQueueItem } from "./repl-compact-wiring.ts"

type Tick = NonNullable<InjectMeta["schedule"]>
type Identity = Pick<Tick, "id" | "instanceKey">
type Payload = {
  text?: unknown
  source?: unknown
  ownTurn?: unknown
  coalesceKey?: unknown
  sessionId?: unknown
  schedule?: unknown
}

/** The session loader can share this bus across REPLs. */
export interface PromptInjectBus {
  on(name: "prompt.inject", handler: (ctx: { payload?: Payload }) => void): () => void
  on(
    name: "schedule.cancel",
    handler: (ctx: { payload?: Identity & { sessionId: string } }) => void,
  ): () => void
}

function validTick(value: unknown): value is Tick {
  if (!value || typeof value !== "object") return false
  const tick = value as Partial<Tick>
  return (
    typeof tick.id === "string" &&
    !!tick.id.trim() &&
    typeof tick.instanceKey === "string" &&
    !!tick.instanceKey.trim() &&
    (tick.delivery === "latest" || tick.delivery === "all") &&
    typeof tick.triggeredAt === "number" &&
    Number.isSafeInteger(tick.triggeredAt) &&
    tick.triggeredAt >= 0
  )
}

function key(job: Identity): string {
  return JSON.stringify([job.id, job.instanceKey])
}

function pending(item: ReplQueueItem, job: Identity): boolean {
  return (
    item.schedule?.delivery === "latest" &&
    item.schedule.id === job.id &&
    item.schedule.instanceKey === job.instanceKey
  )
}

/** Replace only pending rows. A dequeue ends ownership without a separate index. */
export function admitPrompt(
  queue: ReplQueueItem[],
  item: ReplQueueItem,
  at = queue.length,
): boolean {
  const tick = item.schedule
  if (!tick && !item.kind && item.source === "inject" && item.injectSource && item.coalesceKey) {
    const index = queue.findIndex(
      (row) =>
        !row.schedule &&
        !row.kind &&
        row.source === "inject" &&
        row.injectSource === item.injectSource &&
        row.coalesceKey === item.coalesceKey &&
        Boolean(row.ownTurn) === Boolean(item.ownTurn),
    )
    if (index >= 0) {
      queue[index] = item
      return false
    }
  }
  if (tick?.delivery === "latest") {
    const index = queue.findIndex((row) => pending(row, tick))
    const previous = queue[index]
    if (previous?.schedule) {
      const delayed = tick.triggeredAt < previous.schedule.triggeredAt
      queue[index] = {
        ...(delayed ? previous : item),
        schedule: {
          ...(delayed ? previous.schedule : tick),
          firstQueuedAt: previous.schedule.firstQueuedAt ?? previous.schedule.triggeredAt,
          coalescedCount: (previous.schedule.coalescedCount ?? 0) + 1,
        },
      }
      return false
    }
  }
  queue.splice(at, 0, item)
  return true
}

/** Route scheduled events to their session and ignore late ticks after cancellation. */
export function installPromptInject(
  bus: PromptInjectBus,
  onSubmit: SubmitLine,
  sessionId: string | undefined,
  queue: ReplQueueItem[],
  removed: (index: number, notice: string) => void,
): () => void {
  const canceled = new Set<string>()
  const offInject = bus.on("prompt.inject", ({ payload }) => {
    if (typeof payload?.text !== "string") return
    const meta: InjectMeta = {
      injectSource: typeof payload.source === "string" ? payload.source : "",
    }
    if (payload.ownTurn === true) meta.ownTurn = true
    if (payload.schedule !== undefined) {
      if (!sessionId || payload.sessionId !== sessionId || !validTick(payload.schedule)) return
      if (canceled.has(key(payload.schedule))) return
      meta.schedule = payload.schedule
    } else {
      const value = payload.coalesceKey
      if (
        meta.injectSource?.trim() &&
        typeof value === "string" &&
        value.length <= 128 &&
        value.trim()
      ) {
        meta.coalesceKey = value
      }
    }
    onSubmit(payload.text, [], undefined, "inject", meta)
  })
  const offCancel = bus.on("schedule.cancel", ({ payload }) => {
    if (!sessionId || payload?.sessionId !== sessionId || !payload.id || !payload.instanceKey)
      return
    canceled.add(key(payload))
    const index = queue.findIndex((row) => pending(row, payload))
    if (index < 0) return
    queue.splice(index, 1)
    removed(index, `${payload.id}: canceled schedule and removed pending check.`)
  })
  return () => {
    offCancel()
    offInject()
  }
}
