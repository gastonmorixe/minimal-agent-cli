import { describe, expect, it } from "bun:test"
import { LiveBatch } from "./live-batch.ts"

describe("LiveBatch", () => {
  it("repaints at once outside a batch", () => {
    let paints = 0
    const b = new LiveBatch(() => paints++)
    b.request()
    b.request()
    expect(paints).toBe(2)
  })

  it("holds the repaints of a nested batch and runs one at the outer end", () => {
    let paints = 0
    const b = new LiveBatch(() => paints++)
    b.run(() => {
      b.request()
      b.run(() => b.request())
      expect(paints).toBe(0)
      b.request()
    })
    expect(paints).toBe(1)
  })

  it("does not repaint when nothing asked for it", () => {
    let paints = 0
    const b = new LiveBatch(() => paints++)
    b.run(() => {})
    expect(paints).toBe(0)
  })

  it("repaints at the end also when the batch throws", () => {
    let paints = 0
    const b = new LiveBatch(() => paints++)
    expect(() =>
      b.run(() => {
        b.request()
        throw new Error("boom")
      }),
    ).toThrow("boom")
    expect(paints).toBe(1)
    b.request()
    expect(paints).toBe(2)
  })

  it("keeps the first error when the batch and the repaint both throw", () => {
    const b = new LiveBatch(() => {
      throw new Error("repaint")
    })
    expect(() =>
      b.run(() => {
        b.request()
        throw new Error("first")
      }),
    ).toThrow("first")
    // Without a first error, the repaint error comes out.
    expect(() => b.run(() => b.request())).toThrow("repaint")
  })
})
