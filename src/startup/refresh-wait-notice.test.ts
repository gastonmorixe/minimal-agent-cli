/**
 * The two stderr lines for a slow login refresh at the end of the CLI.
 *
 * @module startup/refresh-wait-notice.test
 */

import { describe, expect, it } from "bun:test"

import { refreshWaitNotice } from "./refresh-wait-notice.ts"

describe("refreshWaitNotice", () => {
  it("writes one line for a slow wait and one line for an unsaved login", () => {
    const out: string[] = []
    const notice = refreshWaitNotice({ write: (text: string) => out.push(text) > 0 })
    expect(out).toEqual([])
    notice.onSlow(25_000)
    notice.onUnsaved()
    expect(out).toEqual([
      "[minimal-agent] Saving a refreshed login before exit. This ends in 25 s at most.\n",
      "[minimal-agent] The login refresh did not finish. You may need to sign in again.\n",
    ])
  })
})
