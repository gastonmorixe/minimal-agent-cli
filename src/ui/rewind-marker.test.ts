import { describe, expect, test } from "bun:test"
import { effectiveDisplayWidth as width } from "../terminal/nerd-glyph-width.ts"
import { composeReplayMarker, composeRewindMarker } from "./rewind-marker.ts"
import type { RewindMarkerData } from "./rewind-panel-types.ts"

const plain = (data: RewindMarkerData, columns: number): string[] =>
  composeRewindMarker(data, columns).map((row) => Bun.stripANSI(row))

const GONE = "The model no longer has them."
const TAIL = "/undo brings the chat back"

/** Scene 7: the full texts of the plugin. The CLI cuts them for the width. */
const rewound: RewindMarkerData = {
  title: "↶ Rewound to prompt 6 of 9 · 11:20",
  rows: [
    {
      label: "Removed",
      text: `prompts 6 to 9 and 4 replies above (10:15 to 11:18). ${GONE}`,
    },
    {
      label: "Last kept",
      text: '❯ 5 "run the tests and show me what fails" · "41 pass, 0 fail. No test covers refresh yet."',
    },
    { label: "Stays", text: "6 edited files, as they are now. The model is told." },
  ],
  tail: TAIL,
}

const undone: RewindMarkerData = {
  title: "↶ Undo · the chat of 10:15 to 11:18 is back · 11:34",
  rows: [
    {
      label: "Back",
      text: 'prompts 6 to 9. The last: ❯ 9 "run the full suite and update docs/atuh.md" · "Done. 44 tests pass. I created docs/atuh.md, because that file did not exist."',
    },
    { label: "Removed", text: `your try of 11:20 above: 1 prompt and 1 reply. ${GONE}` },
    { label: "Stays", text: "all files, as they are now. The model is told that 2 changed." },
  ],
  tail: "/undo again brings your try back",
}

describe("composeRewindMarker: the design frames", () => {
  test("scene 7 and scene 2 frame 3, 120 columns", () => {
    expect(plain(rewound, 120)).toEqual([
      "↶ Rewound to prompt 6 of 9 · 11:20",
      "┊ Removed    prompts 6 to 9 and 4 replies above (10:15 to 11:18). The model no longer has them.",
      '┊ Last kept  ❯ 5 "run the tests and show me what fails" · "41 pass, 0 fail. No test covers refresh yet."',
      "┊ Stays      6 edited files, as they are now. The model is told.",
      "╰ /undo brings the chat back",
    ])
  })

  test("scene 9, 80 columns", () => {
    expect(plain(rewound, 80)).toEqual([
      "↶ Rewound to prompt 6 of 9 · 11:20",
      "┊ Removed    prompts 6 to 9 and 4 replies above (10:15 to 11:18).",
      "┊            The model no longer has them.",
      '┊ Last kept  ❯ 5 "run the tests and show me what fails"',
      "┊ Stays      6 edited files, as they are now. The model is told.",
      "╰ /undo brings the chat back",
    ])
  })

  test("scene 9, 50 columns", () => {
    expect(plain(rewound, 50)).toEqual([
      "↶ Rewound to prompt 6 of 9 · 11:20",
      "┊ Removed    prompts 6 to 9 and 4 replies above.",
      "┊            The model no longer has them.",
      '┊ Last kept  ❯ 5 "run the tests and show me wh…"',
      "┊ Stays      6 edited files, as they are now.",
      "╰ /undo brings the chat back",
    ])
  })

  test("scene 8 frame 2, 120 columns", () => {
    expect(plain(undone, 120)).toEqual([
      "↶ Undo · the chat of 10:15 to 11:18 is back · 11:34",
      '┊ Back       prompts 6 to 9. The last: ❯ 9 "run the full suite and update docs/atuh.md" · "Done. 44 tests pass…"',
      "┊ Removed    your try of 11:20 above: 1 prompt and 1 reply. The model no longer has them.",
      "┊ Stays      all files, as they are now. The model is told that 2 changed.",
      "╰ /undo again brings your try back",
    ])
  })

  test("scene 3, 120 columns: long texts are cut at a word", () => {
    const rows = plain(
      {
        title: "↶ Rewound to prompt 9 of 9 · 11:20",
        rows: [
          {
            label: "Last kept",
            text: '❯ 8 "add logout tests with a sub-agent, and put a task on the board for the docs" · "I started A4 (logout-tests) and added the task "Write docs/auth.md" to the board."',
          },
        ],
      },
      120,
    )
    expect(rows[1]).toBe(
      '┊ Last kept  ❯ 8 "add logout tests with a sub-agent, and put a task on the…" · "I started A4 (logout-tests) and…"',
    )
    expect(rows).toHaveLength(2)
  })

  test("scene 11, 120 columns: a second Stays row for live work", () => {
    const data: RewindMarkerData = {
      title: "↶ Rewound to prompt 8 of 9 · 11:20",
      rows: [
        {
          label: "Removed",
          text: `prompts 8 to 9 and 2 replies above (10:58 to 11:18). ${GONE}`,
        },
        {
          label: "Last kept",
          text: '❯ 7 "the 3 failing tests are in session.test.ts, fix them" · "Fixed. The 3 tests await get() now. 44 tests pass."',
        },
        {
          label: "Stays",
          text: '1 edited file, as it is now: docs/atuh.md · the task "Write docs/auth.md". The model is told.',
        },
        {
          label: "",
          text: "● A4 logout-tests still runs. Its report arrives below, about chat that the model no longer has.",
        },
      ],
      tail: TAIL,
    }
    expect(plain(data, 120)).toEqual([
      "↶ Rewound to prompt 8 of 9 · 11:20",
      "┊ Removed    prompts 8 to 9 and 2 replies above (10:58 to 11:18). The model no longer has them.",
      '┊ Last kept  ❯ 7 "the 3 failing tests are in session.test.ts, fix them" · "Fixed. The 3 tests await get() now…"',
      '┊ Stays      1 edited file, as it is now: docs/atuh.md · the task "Write docs/auth.md". The model is told.',
      "┊            ● A4 logout-tests still runs. Its report arrives below, about chat that the model no longer has.",
      "╰ /undo brings the chat back",
    ])
    // Live work keeps one row on a narrow terminal too.
    expect(plain(data, 50).filter((row) => row.includes("A4"))).toEqual([
      "┊            ● A4 logout-tests still runs.",
    ])
  })

  test("scene 13, 120 columns: nothing sent", () => {
    const rows = plain(
      {
        ...rewound,
        title: `${rewound.title} · nothing sent`,
        rows: [
          {
            label: "Stays",
            text: "6 edited files, as they are now. The model is told with your next prompt.",
          },
        ],
      },
      120,
    )
    expect(rows[0]).toBe("↶ Rewound to prompt 6 of 9 · 11:20 · nothing sent")
    expect(rows[1]).toBe(
      "┊ Stays      6 edited files, as they are now. The model is told with your next prompt.",
    )
  })
})

describe("composeRewindMarker: widths", () => {
  test("no row is wider than the terminal, at each width", () => {
    for (const data of [rewound, undone]) {
      for (let columns = 20; columns <= 200; columns++) {
        for (const row of composeRewindMarker(data, columns)) {
          expect(width(row)).toBeLessThanOrEqual(columns)
        }
      }
    }
  })

  test("a long title goes on at a part, and no fact goes away", () => {
    expect(plain({ title: `${undone.title} · nothing sent`, rows: [] }, 50)).toEqual([
      "↶ Undo · the chat of 10:15 to 11:18 is back",
      "  11:34 · nothing sent",
    ])
  })

  test("the prompt text gives way, also with wide characters", () => {
    const rows = plain(
      { title: "t", rows: [{ label: "Last kept", text: `❯ 5 "${"日本語".repeat(20)}"` }] },
      50,
    )
    expect(rows[1]).toEndWith('…"')
    expect(width(rows[1] ?? "")).toBeLessThanOrEqual(50)
  })

  test("a text that is not an exchange wraps at words", () => {
    const text = "nothing. You sent no prompt after the rewind."
    expect(plain({ title: "t", rows: [{ label: "Removed", text }] }, 50).slice(1)).toEqual([
      "┊ Removed    nothing.",
      "┊            You sent no prompt after the rewind.",
    ])
    const kept = "nothing. The chat starts again."
    expect(plain({ title: "t", rows: [{ label: "Last kept", text: kept }] }, 80)[1]).toBe(
      `┊ Last kept  ${kept}`,
    )
  })

  test("terminal controls in the texts do not reach the screen", () => {
    const rows = composeRewindMarker(
      {
        title: "a\x1b[2Jb",
        rows: [{ label: "Stays", text: "x\ny\x1b]0;t\x07" }],
        tail: "/undo\n z",
      },
      80,
    )
    expect(rows.join("|")).not.toContain("\x1b[2J")
    expect(rows.join("|")).not.toContain("\x1b]")
    expect(rows.join("|")).not.toContain("\n")
    expect(rows).toHaveLength(3)
  })
})

describe("composeReplayMarker", () => {
  const ts = new Date(2027, 0, 1, 11, 20, 7).toISOString()
  const replay = (record: Parameters<typeof composeReplayMarker>[0], columns = 120): string[] =>
    composeReplayMarker(record, columns).map((row) => Bun.stripANSI(row))

  test("one row for a rewind and for an undo, with no session id", () => {
    const backupSid = "s-backup-01"
    expect(replay({ kind: "history_edit", ts, backupSid, removed: { firstNumber: 6 } })).toEqual([
      "↶ Rewound to prompt 6 · 11:20",
    ])
    expect(replay({ kind: "history_restore", ts })).toEqual(["↶ Undo · 11:20"])
  })

  test("a record with a count by core has no prompt number", () => {
    expect(replay({ kind: "history_edit", ts, removed: { firstNumber: 0 } })).toEqual([
      "↶ Rewound · 11:20",
    ])
  })

  test("an old record shows the way back, and the id is never cut", () => {
    const backupSid = "06325148-4b07-4d90-ad05-97e6ff12aed1-backup-01"
    expect(replay({ kind: "history_edit", ts, backupSid })).toEqual([
      `↶ Rewound · 11:20 · minimal-agent --resume ${backupSid}`,
    ])
    expect(replay({ kind: "history_edit", ts, backupSid }, 80)).toEqual([
      "↶ Rewound · 11:20",
      `  minimal-agent --resume ${backupSid}`,
    ])
    expect(replay({ kind: "history_edit", ts, backupSid }, 40).join("\n")).toContain(backupSid)
  })

  test("a bad time is left out", () => {
    expect(replay({ kind: "history_restore", ts: "bad" })).toEqual(["↶ Undo"])
  })
})
