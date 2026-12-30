import { describe, expect, it } from "bun:test"

import { readViewport } from "./viewport.ts"

describe("readViewport", () => {
  it("prefers live dimensions and fills each missing axis independently", () => {
    const env = { COLUMNS: "120", LINES: "30" }
    expect(readViewport({ columns: 51, rows: 0 }, env)).toEqual({ columns: 51, rows: 30 })
    expect(readViewport({ rows: 10 }, env)).toEqual({ columns: 120, rows: 10 })
    expect(readViewport({}, env)).toEqual({ columns: 120, rows: 30 })
  })

  it("omits unknown or invalid dimensions instead of inventing limits", () => {
    expect(readViewport({}, {})).toStrictEqual({})
    expect(readViewport({ columns: 0 }, { LINES: "-1" })).toStrictEqual({})
    expect(readViewport({ rows: NaN }, { COLUMNS: "44px" })).toStrictEqual({})
    expect(readViewport({ columns: Infinity }, { LINES: "2.5" })).toStrictEqual({})
    expect(readViewport({ columns: 1 }, {})).toStrictEqual({ columns: 1 })
  })
})
