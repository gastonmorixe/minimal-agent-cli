/**
 * Tests for the `/jobs` overlay state machine: order, selection, the stop
 * and stop-all confirm flow, esc, refresh and the no-op cases.
 */
import { describe, expect, it } from "bun:test"

import { job, patchJob, sketchJobs } from "./jobs.fixtures.ts"
import {
  activeJobs,
  createJobsOverlay,
  type JobsOverlayState,
  jobsOverlayKey,
  orderJobs,
  refreshJobsOverlay,
  selectedJob,
} from "./overlay.ts"

/** Press `keys` one after one, and collect the effects. */
function press(state: JobsOverlayState, ...keys: string[]) {
  const effects: unknown[] = []
  let current = state
  for (const key of keys) {
    const step = jobsOverlayKey(current, key)
    current = step.state
    if (step.effect) effects.push(step.effect)
  }
  return { state: current, effects }
}

const ids = (state: JobsOverlayState): string[] => state.rows.map((row) => row.id)

describe("orderJobs", () => {
  it("puts running first, then queued, then finished", () => {
    const jobs = [
      job({ id: "j1", status: "done" }),
      job({ id: "j2", status: "queued" }),
      job({ id: "j3", status: "running" }),
      job({ id: "j4", status: "failed" }),
    ]
    expect(orderJobs(jobs).map((row) => row.id)).toEqual(["j3", "j2", "j4", "j1"])
  })

  it("orders each group by the number in the id, the highest first", () => {
    const jobs = ["j2", "j10", "j9", "j100", "j1"].map((id) => job({ id, status: "done" }))
    expect(orderJobs(jobs).map((row) => row.id)).toEqual(["j100", "j10", "j9", "j2", "j1"])
  })

  it("puts an id with no digits after the ids with digits", () => {
    const jobs = ["abc", "j3", "xyz", "j4"].map((id) => job({ id, status: "done" }))
    expect(orderJobs(jobs).map((row) => row.id)).toEqual(["j4", "j3", "xyz", "abc"])
  })

  it("does not change the input", () => {
    const jobs = [job({ id: "j1", status: "done" }), job({ id: "j2" })]
    const copy = jobs.slice()
    orderJobs(jobs)
    expect(jobs).toEqual(copy)
  })

  it("treats timedout, stopped and lost as finished", () => {
    const statuses = ["timedout", "stopped", "lost"] as const
    const jobs = statuses.map((status, i) => job({ id: `j${i + 1}`, status }))
    jobs.push(job({ id: "j0", status: "running" }))
    expect(orderJobs(jobs)[0]?.id).toBe("j0")
  })
})

describe("createJobsOverlay", () => {
  it("selects the first row and opens no prompt", () => {
    const state = createJobsOverlay(sketchJobs())
    expect(state.selected).toBe(0)
    expect(state.confirm).toBeNull()
    expect(ids(state)).toEqual(["j8", "j7", "j6", "j5", "j4"])
    expect(selectedJob(state)?.id).toBe("j8")
  })

  it("accepts an empty list", () => {
    const state = createJobsOverlay([])
    expect(state.rows).toEqual([])
    expect(selectedJob(state)).toBeUndefined()
    expect(activeJobs(state)).toEqual([])
  })
})

describe("selection", () => {
  it("moves with the arrow keys and stops at both ends", () => {
    let state = createJobsOverlay(sketchJobs())
    state = press(state, "ArrowUp").state
    expect(state.selected).toBe(0)
    state = press(state, "ArrowDown", "ArrowDown").state
    expect(state.selected).toBe(2)
    state = press(state, "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown").state
    expect(state.selected).toBe(4)
    state = press(state, "ArrowUp").state
    expect(state.selected).toBe(3)
  })

  it("gives the same state object when the selection cannot move", () => {
    const state = createJobsOverlay(sketchJobs())
    expect(jobsOverlayKey(state, "ArrowUp").state).toBe(state)
  })

  it("never produces an effect for a move", () => {
    const { effects } = press(createJobsOverlay(sketchJobs()), "ArrowDown", "ArrowUp")
    expect(effects).toEqual([])
  })
})

describe("stop one job", () => {
  it("s asks to confirm and does not stop yet", () => {
    const step = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s")
    expect(step.effect).toBeUndefined()
    expect(step.state.confirm).toEqual({ kind: "stop", id: "j8" })
  })

  it("s then y emits stop(id) and closes the prompt", () => {
    const { state, effects } = press(createJobsOverlay(sketchJobs()), "s", "y")
    expect(effects).toEqual([{ kind: "stop", id: "j8" }])
    expect(state.confirm).toBeNull()
  })

  it("stops the selected job, not the first", () => {
    const { effects } = press(createJobsOverlay(sketchJobs()), "ArrowDown", "s", "y")
    expect(effects).toEqual([{ kind: "stop", id: "j7" }])
  })

  it("s then n cancels with no effect", () => {
    const { state, effects } = press(createJobsOverlay(sketchJobs()), "s", "n")
    expect(effects).toEqual([])
    expect(state.confirm).toBeNull()
  })

  it("accepts capital Y and N", () => {
    expect(press(createJobsOverlay(sketchJobs()), "s", "Y").effects).toEqual([
      { kind: "stop", id: "j8" },
    ])
    expect(press(createJobsOverlay(sketchJobs()), "s", "N").effects).toEqual([])
  })

  it("esc inside the prompt closes the prompt and keeps the overlay open", () => {
    const { state, effects } = press(createJobsOverlay(sketchJobs()), "s", "Escape")
    expect(effects).toEqual([])
    expect(state.confirm).toBeNull()
    expect(press(state, "Escape").effects).toEqual([{ kind: "close" }])
  })

  it("ignores every other key while the prompt is open", () => {
    const open = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s").state
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "x", "s", "S", " "]) {
      const step = jobsOverlayKey(open, key)
      expect(step.state).toBe(open)
      expect(step.effect).toBeUndefined()
    }
  })

  it("stops a queued job", () => {
    const state = createJobsOverlay([job({ id: "j3", status: "queued" })])
    expect(press(state, "s", "y").effects).toEqual([{ kind: "stop", id: "j3" }])
  })

  it("a second y does nothing, so one prompt gives one stop", () => {
    const { effects } = press(createJobsOverlay(sketchJobs()), "s", "y", "y")
    expect(effects).toEqual([{ kind: "stop", id: "j8" }])
  })
})

describe("stop of a finished job", () => {
  it.each(["done", "failed", "timedout", "stopped", "lost"] as const)(
    "is a no-op for a %s job",
    (status) => {
      const state = createJobsOverlay([job({ id: "j1", status })])
      const step = jobsOverlayKey(state, "s")
      expect(step.state).toBe(state)
      expect(step.effect).toBeUndefined()
      expect(press(state, "s", "y").effects).toEqual([])
    },
  )

  it("is a no-op when the selection moves to a finished row", () => {
    const state = press(createJobsOverlay(sketchJobs()), "ArrowDown", "ArrowDown").state
    expect(selectedJob(state)?.id).toBe("j6")
    expect(press(state, "s", "y").effects).toEqual([])
  })

  it("closes a prompt when its job ends before the user answers", () => {
    const asked = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s").state
    const settled = patchJob(sketchJobs(), "j8", { status: "done" })
    const refreshed = refreshJobsOverlay(asked, settled)
    expect(refreshed.confirm).toBeNull()
    expect(press(refreshed, "y").effects).toEqual([])
  })

  it("does not stop a job that ended between the refresh and the key", () => {
    const asked = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s").state
    const stale: JobsOverlayState = {
      ...asked,
      rows: patchJob(asked.rows, "j8", { status: "done" }),
    }
    const step = jobsOverlayKey(stale, "y")
    expect(step.effect).toBeUndefined()
    expect(step.state.confirm).toBeNull()
  })
})

describe("stop all", () => {
  it("S asks to confirm, then y emits stopAll once", () => {
    const asked = jobsOverlayKey(createJobsOverlay(sketchJobs()), "S")
    expect(asked.effect).toBeUndefined()
    expect(asked.state.confirm).toEqual({ kind: "stopAll" })
    const { state, effects } = press(createJobsOverlay(sketchJobs()), "S", "y")
    expect(effects).toEqual([{ kind: "stopAll" }])
    expect(state.confirm).toBeNull()
  })

  it("S then n cancels with no effect", () => {
    expect(press(createJobsOverlay(sketchJobs()), "S", "n").effects).toEqual([])
  })

  it("works when a finished row is selected", () => {
    const state = press(createJobsOverlay(sketchJobs()), "ArrowDown", "ArrowDown").state
    expect(press(state, "S", "y").effects).toEqual([{ kind: "stopAll" }])
  })

  it("is a no-op when no job is active", () => {
    const state = createJobsOverlay([
      job({ id: "j1", status: "done" }),
      job({ id: "j2", status: "lost" }),
    ])
    const step = jobsOverlayKey(state, "S")
    expect(step.state).toBe(state)
    expect(step.effect).toBeUndefined()
  })

  it("closes the prompt when the last active job ends", () => {
    const asked = jobsOverlayKey(createJobsOverlay([job({ id: "j1" })]), "S").state
    const refreshed = refreshJobsOverlay(asked, [job({ id: "j1", status: "done" })])
    expect(refreshed.confirm).toBeNull()
  })

  it("counts the running and the queued jobs as active", () => {
    const state = createJobsOverlay([
      job({ id: "j1", status: "queued" }),
      job({ id: "j2" }),
      job({ id: "j3", status: "done" }),
    ])
    expect(activeJobs(state).map((row) => row.id)).toEqual(["j2", "j1"])
  })
})

describe("close and unknown keys", () => {
  it("esc without a prompt asks the host to close", () => {
    const state = createJobsOverlay(sketchJobs())
    expect(jobsOverlayKey(state, "Escape")).toEqual({ state, effect: { kind: "close" } })
  })

  it("swallows other keys and keeps the same state", () => {
    const state = createJobsOverlay(sketchJobs())
    for (const key of ["Enter", "d", "x", "k", "a", "ArrowLeft", "Backspace", "y", "n"]) {
      const step = jobsOverlayKey(state, key)
      expect(step.state).toBe(state)
      expect(step.effect).toBeUndefined()
    }
  })

  it("an empty list takes every key with no effect, except esc", () => {
    const state = createJobsOverlay([])
    for (const key of ["ArrowUp", "ArrowDown", "s", "S", "y", "Enter"]) {
      const step = jobsOverlayKey(state, key)
      expect(step.state).toBe(state)
      expect(step.effect).toBeUndefined()
    }
    expect(jobsOverlayKey(state, "Escape").effect).toEqual({ kind: "close" })
  })
})

describe("refreshJobsOverlay", () => {
  it("keeps the selection on the same job when the order changes", () => {
    let state = createJobsOverlay(sketchJobs())
    state = press(state, "ArrowDown").state
    expect(selectedJob(state)?.id).toBe("j7")
    const next = [job({ id: "j9", tool: "Grep" }), ...sketchJobs()]
    const refreshed = refreshJobsOverlay(state, next)
    expect(selectedJob(refreshed)?.id).toBe("j7")
    expect(refreshed.selected).toBe(2)
  })

  it("moves a job that settled below the running jobs", () => {
    const state = createJobsOverlay(sketchJobs())
    const next = patchJob(sketchJobs(), "j8", { status: "done" })
    const refreshed = refreshJobsOverlay(state, next)
    expect(ids(refreshed)).toEqual(["j7", "j8", "j6", "j5", "j4"])
    expect(selectedJob(refreshed)?.id).toBe("j8")
  })

  it("clamps the index when the selected job is gone", () => {
    let state = createJobsOverlay(sketchJobs())
    state = press(state, "ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown").state
    const refreshed = refreshJobsOverlay(state, sketchJobs().slice(0, 2))
    expect(refreshed.selected).toBe(1)
  })

  it("gives selection 0 for an empty list", () => {
    const refreshed = refreshJobsOverlay(createJobsOverlay(sketchJobs()), [])
    expect(refreshed.selected).toBe(0)
    expect(refreshed.rows).toEqual([])
  })

  it("keeps a prompt whose job still runs", () => {
    const asked = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s").state
    const ticking = patchJob(sketchJobs(), "j8", { elapsedMs: 73_000 })
    expect(refreshJobsOverlay(asked, ticking).confirm).toEqual({ kind: "stop", id: "j8" })
  })

  it("keeps the prompt for a job that is not at the selection", () => {
    const asked = jobsOverlayKey(createJobsOverlay(sketchJobs()), "s").state
    const next = [job({ id: "j20" }), ...sketchJobs()]
    const refreshed = refreshJobsOverlay(asked, next)
    expect(refreshed.confirm).toEqual({ kind: "stop", id: "j8" })
    expect(press(refreshed, "y").effects).toEqual([{ kind: "stop", id: "j8" }])
  })
})
