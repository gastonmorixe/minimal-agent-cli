/**
 * The rewind panel against the frames that the owner approved.
 *
 * A design frame of 80 or 50 columns uses the last column. The product keeps
 * that column free as the wrap guard. So `frameOf` renders with 1 column more,
 * and the real sizes have their own tests at the end.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { displayWidth, stripAnsi } from "@minimal-agent/core/plugin-api/utils/term-width"
import type { RewindPanelView, RewindRow, StripRow } from "./rewind-panel-types.ts"
import { renderRewindPanel } from "./rewind-panel-view.ts"

type Part = StripRow["parts"][number]
type Pairs = RewindPanelView["keyRow"]["pairs"]

const plain = (view: RewindPanelView, columns: number, rows: number): string[] =>
  renderRewindPanel(view, columns, rows).map((line) => stripAnsi(line).trimEnd())
/** The panel with `cells` usable cells, as the design frames have them. */
const frameOf = (view: RewindPanelView, cells: number, rows: number): string[] =>
  plain(view, cells + 1, rows)
const lines = (frame: string): string[] => frame.split("\n").slice(1, -1)

const PROMPTS: Record<number, [time: string, text: string, tools: number, plus?: number]> = {
  1: ["09:02", "read src/auth and tell me how the token refresh works", 9],
  2: ["09:14", "[Paste 38 lines] this trace is from staging. which of the 3 places throws?", 4],
  3: ["09:21", "[Image 1] the login page shows this error after a refresh", 3],
  4: ["09:33", "fix the cookie name in middleware.ts", 5],
  5: ["09:58", "run the tests and show me what fails", 3, 1],
  6: [
    "10:15",
    "refactor src/auth/session.ts so the token refresh lives in one place. keep the public API of SessionStore.",
    28,
  ],
  7: ["10:41", "the 3 failing tests are in session.test.ts, fix them", 14, 1],
  8: [
    "10:58",
    "add logout tests with a sub-agent, and put a task on the board for the docs",
    12,
    1,
  ],
  9: ["11:12", "run the full suite and update docs/atuh.md", 7],
  12: ["12:31", "add a rate limit to the login route", 27, 12],
  14: ["13:05", "review the rate limit with 3 sub-agents", 34, 9],
  18: ["14:25", "[Image 2] the dashboard shows 429 for normal users", 9, 5],
  19: ["14:41", "the rate limit test is flaky, find out why", 18, 8],
  20: ["14:55", "raise the login limit to 10 in a minute", 23, 11],
  21: ["15:10", "add rate limits to refresh and logout with 3 sub-agents", 52, 16],
}

type PromptRow = Extract<RewindRow, { kind: "prompt" }>
function prompt(number: number, extra: Partial<PromptRow> = {}): PromptRow {
  const [time, full, tools, plus] = PROMPTS[number]
  const chip = /^\[[^\]]+\]/u.exec(full)?.[0] ?? ""
  const text = full.slice(chip.length)
  return {
    kind: "prompt",
    id: `p${number}`,
    number,
    time,
    parts: [...(chip ? [{ text: chip, tone: "chip" as const }] : []), { text }],
    tools,
    ...(plus === undefined ? {} : { plus }),
    ...extra,
  }
}
const prompts = (...numbers: number[]): PromptRow[] => numbers.map((number) => prompt(number))

const value = (label: string, ...parts: (string | Part)[]): StripRow => ({
  label,
  labelTone: "violet",
  parts: parts.map((part) => (typeof part === "string" ? { text: part } : part)),
  cut: "parts",
})
const more = (...parts: (string | Part)[]): StripRow => value("", ...parts)
const reply = (label: "first" | "last", text: string): StripRow => ({
  label,
  labelTone: "dim",
  parts: [{ text, tone: "dim" }],
  cut: "ellipsis",
})
const warning = (text: string): StripRow => ({ parts: [{ text, tone: "gold" }], cut: "ellipsis" })
const pairs = (...list: [key: string, verb: string][]): Pairs =>
  list.map(([key, verb]) => ({ key, verb }))

const FIRST_6 = "I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail."
const LAST_9 = "Done. 44 tests pass. I created docs/atuh.md, because that file did not exist."
const A4: Part = { text: "● A4 logout-tests still runs", tone: "sky" }
const DRAFT = "also check the logout path for the same bug"
const listKeys = (tab: string): Pairs => {
  const edit = pairs(["Enter", "edit"], ["Esc", "close"], ["↑↓", "select"], ["→", "more"])
  return [...edit, ...pairs(["Tab", tab], ["type", "to filter"])]
}
const SEND_KEYS = pairs(["Enter", "rewind and send"], ["Esc", "back to the list"])
const UNDO_KEYS = pairs(["Enter", "undo"], ["Esc", "close"], ["↓", "select"])
const STRIP_6: StripRow[] = [
  value("Goes away", "3 later prompts", "4 replies", "61 tool calls", "2 not typed"),
  reply("first", FIRST_6),
  reply("last", LAST_9),
  value("Stays", "6 files edited: session.ts, refresh.ts, middleware.ts +3"),
  more("4 Bash commands: not tracked", A4, "1 task added"),
]
const SHORT_6: StripRow[] = [
  value("Goes away", "3 prompts", "4 replies", "61 tool calls", "2 not typed"),
  reply("first", FIRST_6),
  reply("last", LAST_9),
  value("Stays", "6 files", "4 Bash", { text: "● A4 runs", tone: "sky" }),
]

const scene1: RewindPanelView = {
  title: { text: "Rewind · 9/9 · ↓4", tone: "normal" },
  rows: prompts(9, 8, 7, 6, 5, 4, 3, 2, 1),
  selected: 0,
  strip: [
    value("Goes away", "1 reply", "7 tool calls"),
    reply("first", "I ran the suite: 44 tests pass. Then I looked for docs/atuh.md."),
    reply("last", LAST_9),
    value("Stays", "1 file edited: docs/atuh.md"),
    more("1 Bash command: not tracked"),
  ],
  keyRow: { pairs: listKeys("show all") },
}
const scene2: RewindPanelView = {
  ...scene1,
  title: { text: "Rewind · 6/9 · ↓4", tone: "normal" },
  selected: 3,
  strip: STRIP_6,
}
const staged: RewindPanelView = {
  title: {
    text: "↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet · edited",
    tone: "normal",
  },
  strip: STRIP_6,
  draftRow: DRAFT,
  keyRow: { pairs: SEND_KEYS },
}
const filtered: RewindPanelView = {
  title: { text: "Rewind · 12/30 · filter: rate▏ · 4 found", tone: "normal" },
  rows: prompts(21, 19, 14, 12),
  selected: 3,
  strip: [
    value("Goes away", "18 later prompts", "19 replies", "388 tool calls", "160 not typed", {
      text: "⚠ context goes up: 52% to about 71%",
      tone: "gold",
      keep: true,
    }),
    reply("first", "I added a fixed window limiter to the login route: 5 tries in a minute."),
    reply("last", "The suite passes: 212 tests. I posted the result to the team channel."),
    value("Stays", "31 files edited: limiter.ts, login.ts, config.ts +28"),
    more("57 Bash commands: not tracked", "6 tasks added", "1 timer", "4 messages sent to peers"),
  ],
  keyRow: {
    pairs: pairs(["Enter", "edit"], ["Esc", "clear filter"], ["↑↓", "select"], ["→", "more"]),
  },
}
const showAll: RewindPanelView = {
  title: { text: "Rewind · 21/30 · all 200 · ↑95 ↓100", tone: "normal" },
  rows: [
    {
      kind: "other",
      id: "a",
      time: "15:31",
      origin: "agent",
      text: "A11 (limit-tests) finished: 6 tests pass",
    },
    {
      kind: "other",
      id: "b",
      time: "15:27",
      origin: "peer",
      text: "Dorothy: staging shows 429 on /refresh again",
    },
    { kind: "other", id: "c", time: "15:20", origin: "timer", text: "check the CI run and report" },
    prompt(21),
    { kind: "other", id: "d", time: "15:07", origin: "note", text: "1 background job finished" },
  ],
  selected: 3,
  strip: [
    value("Goes away", "9 later prompts", "10 replies", "200 tool calls", "89 not typed"),
    reply("first", "I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests."),
    reply("last", "The suite passes: 212 tests. I posted the result to the team channel."),
    value("Stays", "14 files edited: refresh.ts, logout.ts, limiter.ts +11"),
    more("22 Bash commands: not tracked", "2 tasks added", "1 timer"),
  ],
  keyRow: { pairs: listKeys("typed only") },
}
const IMAGE_STRIP: StripRow[] = [
  value("Goes away", "6 later prompts", "7 replies", "72 tool calls", "3 not typed"),
  reply(
    "first",
    'The screenshot shows "401 token expired" on /login. The cause is the old cookie name.',
  ),
  reply("last", LAST_9),
  value("Stays", "6 files edited", "6 Bash commands: not tracked", A4),
  warning("⚠ Image 1 does not come back. Attach it again before you send."),
]
const image: RewindPanelView = {
  ...scene1,
  title: { text: "Rewind · 3/9 · ↑4", tone: "normal" },
  rows: prompts(5, 4, 3, 2, 1),
  selected: 2,
  strip: IMAGE_STRIP,
}
const imageStaged: RewindPanelView = {
  ...staged,
  title: { text: "↶ Rewind to prompt 3 of 9 · 09:21 · nothing removed yet", tone: "normal" },
  strip: IMAGE_STRIP,
}
const question: RewindPanelView = {
  ...staged,
  title: { text: "↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet", tone: "normal" },
  keyRow: {
    question: "⚠ Send the same prompt again?",
    pairs: pairs(["Enter", "rewind and send"], ["Esc", "back"]),
  },
}
const undo: RewindPanelView = {
  title: { text: "Rewind · removed chat · ↓2", tone: "normal" },
  rows: [
    {
      kind: "removed",
      id: "s-backup-01",
      time: "11:20",
      text: "removed chat · prompts 6 to 9 · 4 replies",
    },
    prompt(6, { time: "11:20", tools: 9, plus: 1 }),
    ...prompts(5, 4, 3, 2, 1),
  ],
  selected: 0,
  strip: [
    value("Comes back", "4 prompts", "4 replies", "61 tool calls, from 10:15 to 11:18"),
    reply("first", `❯ 6 ${PROMPTS[6][1]}`),
    reply("last", LAST_9),
    value(
      "Goes away",
      "your try of 11:20: 1 prompt",
      "1 reply",
      "9 tool calls. It is saved first.",
    ),
    value("Stays", "all files, as they are now: 2 edited after the rewind"),
  ],
  keyRow: { pairs: UNDO_KEYS },
}
const redo: RewindPanelView = {
  title: { text: "Rewind · removed chat · ↓5", tone: "normal" },
  rows: [
    {
      kind: "removed",
      id: "s-backup-02",
      time: "11:34",
      text: "removed chat · your try of 11:20 · 1 prompt · 1 reply",
    },
    ...prompts(9, 8, 7, 6, 5, 4, 3, 2, 1),
  ],
  selected: 0,
  strip: [
    value("Comes back", "your try of 11:20: 1 prompt", "1 reply", "9 tool calls"),
    reply("first", `❯ 6 ${PROMPTS[6][1]}`),
    reply(
      "last",
      "get() is sync again. The public API of SessionStore is the same as at 10:15. 44 tests pass.",
    ),
    value("Goes away", "prompts 6 to 9", "4 replies", "61 tool calls. They are saved first."),
    value("Stays", "all files, as they are now"),
  ],
  keyRow: { pairs: UNDO_KEYS },
}
const running: RewindPanelView = {
  ...scene1,
  title: { text: "Rewind · 21/21 · ● turn running · ↓17", tone: "normal" },
  rows: [
    prompt(21, { tools: 23, plus: 0 }),
    ...prompts(20, 19, 18),
    { kind: "compaction", time: "14:20" },
  ],
  strip: [
    value("Goes away", "the reply so far", "23 tool calls", "the running turn stops first"),
    reply("first", "I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests."),
    reply("last", "refresh.ts has the limiter now. I go on with logout.ts."),
    value("Stays", "2 files edited: refresh.ts, limiter.ts"),
    more(
      "3 Bash commands: not tracked",
      { text: "● A9, A10, A11 still run", tone: "sky" },
      { text: "⧗ 2 queued", tone: "violet" },
    ),
  ],
}
const stopQuestion: RewindPanelView = {
  title: {
    text: "↶ Rewind to prompt 21 of 21 · 15:10 · nothing removed yet · ● turn running · edited",
    tone: "normal",
  },
  strip: [
    value("Goes away", "the reply so far", "26 tool calls", "the running turn stops first"),
    reply("first", "I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests."),
    reply("last", "logout.ts has the limiter too. I wait for A9, A10 and A11."),
    value("Stays", "3 files edited: refresh.ts, limiter.ts, logout.ts"),
    more(
      "3 Bash commands: not tracked",
      { text: "● A9, A10, A11 still run", tone: "sky" },
      { text: "⧗ 2 queued: sent after your prompt", tone: "violet" },
    ),
  ],
  keyRow: {
    question: "⚠ Stop the running turn?",
    pairs: pairs(["Enter", "stop, rewind and send"], ["Esc", "back"]),
  },
}
const changed: RewindPanelView = {
  ...staged,
  title: {
    text: "✘ Not rewound. The chat changed at the same time. Nothing was removed.",
    tone: "error",
  },
  strip: [
    value("Goes away", "3 later prompts", "4 replies", "61 tool calls", "3 not typed"),
    ...STRIP_6.slice(1, 4),
    more("4 Bash commands: not tracked", "1 task added"),
  ],
  keyRow: { pairs: pairs(["Enter", "try again"], ["Esc", "back to the list"]) },
}
const gone: RewindPanelView = {
  title: { text: "⚠ Prompt 9 is no longer in the chat. Nothing was removed.", tone: "warn" },
  strip: [
    {
      parts: [{ text: "Another window of this session changed the chat while you edited." }],
      cut: "ellipsis",
    },
    {
      parts: [{ text: "Your text is kept. It stays in the editor as a draft." }],
      cut: "ellipsis",
    },
  ],
  draftRow: DRAFT,
  keyRow: { pairs: pairs(["Esc", "back to the list"]) },
}
const actions: RewindPanelView = {
  title: { text: "Rewind · 6/9", tone: "normal", tail: PROMPTS[6][1] },
  rows: [
    {
      kind: "action",
      id: "edit",
      label: "Edit and send",
      hint: "The prompt goes to the editor. Nothing is removed until you send.",
    },
    {
      kind: "action",
      id: "stop",
      label: "Rewind and stop",
      hint: "Go back now and send nothing. The prompt waits in the editor.",
    },
  ],
  selected: 1,
  strip: STRIP_6,
  keyRow: {
    pairs: pairs(["Enter", "rewind, send nothing"], ["Esc", "back"], ["↑↓", "select"]),
  },
}
const waiting: RewindPanelView = {
  title: { text: "", tone: "normal" },
  strip: [],
  draftRow: DRAFT,
  keyRow: {
    question: "Prompt 6 waits below. Send it, change it, or clear it to get your draft back.",
    pairs: [],
  },
}
const loading: RewindPanelView = {
  title: { text: "Rewind · reading the chat…", tone: "normal" },
  rows: [],
  strip: [],
  keyRow: { pairs: pairs(["Esc", "close"]) },
}

const saved = { NO_COLOR: process.env.NO_COLOR, TERM: process.env.TERM }
beforeEach(() => {
  delete process.env.NO_COLOR
  process.env.TERM = "xterm-256color"
})
afterEach(() => {
  for (const [key, old] of Object.entries(saved)) {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  }
})

describe("design frames at 120 columns", () => {
  const cases: [name: string, view: RewindPanelView, frame: string][] = [
    [
      "scene 1 frame 2: the list opens",
      scene1,
      `
Rewind · 9/9 · ↓4
▌   9  11:12  run the full suite and update docs/atuh.md                               7 tools
┊   8  10:58  add logout tests with a sub-agent, and put a task on the board for t…   12 tools    +1
┊   7  10:41  the 3 failing tests are in session.test.ts, fix them                    14 tools    +1
┊   6  10:15  refactor src/auth/session.ts so the token refresh lives in one place…   28 tools
┊   5  09:58  run the tests and show me what fails                                     3 tools    +1
┊ Goes away  1 reply · 7 tool calls
┊ first      I ran the suite: 44 tests pass. Then I looked for docs/atuh.md.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      1 file edited: docs/atuh.md
┊            1 Bash command: not tracked
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`,
    ],
    [
      "scene 2 frame 1: 3 prompts back",
      scene2,
      `
Rewind · 6/9 · ↓4
┊   9  11:12  run the full suite and update docs/atuh.md                               7 tools
┊   8  10:58  add logout tests with a sub-agent, and put a task on the board for t…   12 tools    +1
┊   7  10:41  the 3 failing tests are in session.test.ts, fix them                    14 tools    +1
▌   6  10:15  refactor src/auth/session.ts so the token refresh lives in one place…   28 tools
┊   5  09:58  run the tests and show me what fails                                     3 tools    +1
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs · 1 task added
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`,
    ],
    [
      "scene 2 frame 2: the staged band",
      staged,
      `
↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet · edited
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs · 1 task added
┊ Your draft also check the logout path for the same bug
╰ Enter rewind and send · Esc back to the list
`,
    ],
    [
      "scene 4 frame 1: a filter, and the context goes up",
      filtered,
      `
Rewind · 12/30 · filter: rate▏ · 4 found
┊  21  15:10  add rate limits to refresh and logout with 3 sub-agents                 52 tools   +16
┊  19  14:41  the rate limit test is flaky, find out why                              18 tools    +8
┊  14  13:05  review the rate limit with 3 sub-agents                                 34 tools    +9
▌  12  12:31  add a rate limit to the login route                                     27 tools   +12
┊
┊ Goes away  18 later prompts · 19 replies · 160 not typed · ⚠ context goes up: 52% to about 71%
┊ first      I added a fixed window limiter to the login route: 5 tries in a minute.
┊ last       The suite passes: 212 tests. I posted the result to the team channel.
┊ Stays      31 files edited: limiter.ts, login.ts, config.ts +28
┊            57 Bash commands: not tracked · 6 tasks added · 1 timer · 4 messages sent to peers
╰ Enter edit · Esc clear filter · ↑↓ select · → more
`,
    ],
    [
      "scene 4 frame 2: all records",
      showAll,
      `
Rewind · 21/30 · all 200 · ↑95 ↓100
┊      15:31  agent  A11 (limit-tests) finished: 6 tests pass
┊      15:27  peer   Dorothy: staging shows 429 on /refresh again
┊      15:20  timer  check the CI run and report
▌  21  15:10  add rate limits to refresh and logout with 3 sub-agents                 52 tools   +16
┊      15:07  note   1 background job finished
┊ Goes away  9 later prompts · 10 replies · 200 tool calls · 89 not typed
┊ first      I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests.
┊ last       The suite passes: 212 tests. I posted the result to the team channel.
┊ Stays      14 files edited: refresh.ts, logout.ts, limiter.ts +11
┊            22 Bash commands: not tracked · 2 tasks added · 1 timer
╰ Enter edit · Esc close · ↑↓ select · → more · Tab typed only · type to filter
`,
    ],
    [
      "scene 5 frame 1: chips and a warning",
      image,
      `
Rewind · 3/9 · ↑4
┊   5  09:58  run the tests and show me what fails                                     3 tools    +1
┊   4  09:33  fix the cookie name in middleware.ts                                     5 tools
▌   3  09:21  [Image 1] the login page shows this error after a refresh                3 tools
┊   2  09:14  [Paste 38 lines] this trace is from staging. which of the 3 places t…    4 tools
┊   1  09:02  read src/auth and tell me how the token refresh works                    9 tools
┊ Goes away  6 later prompts · 7 replies · 72 tool calls · 3 not typed
┊ first      The screenshot shows "401 token expired" on /login. The cause is the old cookie name.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited · 6 Bash commands: not tracked · ● A4 logout-tests still runs
┊ ⚠ Image 1 does not come back. Attach it again before you send.
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`,
    ],
    [
      "scene 5 frame 2: the staged band with a warning",
      imageStaged,
      `
↶ Rewind to prompt 3 of 9 · 09:21 · nothing removed yet
┊ Goes away  6 later prompts · 7 replies · 72 tool calls · 3 not typed
┊ first      The screenshot shows "401 token expired" on /login. The cause is the old cookie name.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited · 6 Bash commands: not tracked · ● A4 logout-tests still runs
┊ ⚠ Image 1 does not come back. Attach it again before you send.
┊ Your draft also check the logout path for the same bug
╰ Enter rewind and send · Esc back to the list
`,
    ],
    [
      "scene 6 frame 1: the question",
      question,
      `
↶ Rewind to prompt 6 of 9 · 10:15 · nothing removed yet
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs · 1 task added
┊ Your draft also check the logout path for the same bug
╰ ⚠ Send the same prompt again? Enter rewind and send · Esc back
`,
    ],
    [
      "scene 10 frame 1: the panel of a running turn",
      running,
      `
Rewind · 21/21 · ● turn running · ↓17
▌  21  15:10  add rate limits to refresh and logout with 3 sub-agents                 23 tools
┊  20  14:55  raise the login limit to 10 in a minute                                 23 tools   +11
┊  19  14:41  the rate limit test is flaky, find out why                              18 tools    +8
┊  18  14:25  [Image 2] the dashboard shows 429 for normal users                       9 tools    +5
┊      14:20  context compacted
┊ Goes away  the reply so far · 23 tool calls · the running turn stops first
┊ first      I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests.
┊ last       refresh.ts has the limiter now. I go on with logout.ts.
┊ Stays      2 files edited: refresh.ts, limiter.ts
┊            3 Bash commands: not tracked · ● A9, A10, A11 still run · ⧗ 2 queued
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`,
    ],
    [
      "scene 13 frame 1: the actions",
      actions,
      `
Rewind · 6/9 · refactor src/auth/session.ts so the token refresh lives in one place…
┊ Edit and send     The prompt goes to the editor. Nothing is removed until you send.
▌ Rewind and stop   Go back now and send nothing. The prompt waits in the editor.
┊
┊
┊
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() async. 3 tests fail.
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs · 1 task added
╰ Enter rewind, send nothing · Esc back · ↑↓ select
`,
    ],
    [
      "scene 13 frame 2: the draft waits",
      waiting,
      `
┊ Your draft also check the logout path for the same bug
╰ Prompt 6 waits below. Send it, change it, or clear it to get your draft back.
`,
    ],
  ]
  for (const [name, view, frame] of cases) {
    test(name, () => expect(plain(view, 120, 40)).toEqual(lines(frame)))
  }

  test("scene 6 frame 2: edited takes the place of the tool count", () => {
    const rows = scene2.rows?.map((row) =>
      row.kind === "prompt" && row.number === 6 ? { ...row, edited: true } : row,
    )
    const expected = plain(scene2, 120, 40)
    expected[4] =
      "▌   6  10:15  refactor src/auth/session.ts so the token refresh lives in one place…     edited"
    expect(plain({ ...scene2, rows }, 120, 40)).toEqual(expected)
  })
})

// Errata 7 of the spec: the limit of 100 cells wins over these frames.
describe("design frames with a row over 100 cells", () => {
  test("scene 8 frame 1: the undo list", () => {
    expect(plain(undo, 120, 40)).toEqual(
      lines(`
Rewind · removed chat · ↓2
▌   ↶  11:20  removed chat · prompts 6 to 9 · 4 replies
┊   6  11:20  refactor src/auth/session.ts so the token refresh lives in one place…    9 tools    +1
┊   5  09:58  run the tests and show me what fails                                     3 tools    +1
┊   4  09:33  fix the cookie name in middleware.ts                                     5 tools
┊   3  09:21  [Image 1] the login page shows this error after a refresh                3 tools
┊ Comes back 4 prompts · 4 replies · 61 tool calls, from 10:15 to 11:18
┊ first      ❯ 6 refactor src/auth/session.ts so the token refresh lives in one place. keep the pub…
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did not exist.
┊ Goes away  your try of 11:20: 1 prompt · 1 reply · 9 tool calls. It is saved first.
┊ Stays      all files, as they are now: 2 edited after the rewind
╰ Enter undo · Esc close · ↓ select
`),
    )
  })

  test("scene 8 frame 3: the second undo", () => {
    expect(plain(redo, 120, 40)).toEqual(
      lines(`
Rewind · removed chat · ↓5
▌   ↶  11:34  removed chat · your try of 11:20 · 1 prompt · 1 reply
┊   9  11:12  run the full suite and update docs/atuh.md                               7 tools
┊   8  10:58  add logout tests with a sub-agent, and put a task on the board for t…   12 tools    +1
┊   7  10:41  the 3 failing tests are in session.test.ts, fix them                    14 tools    +1
┊   6  10:15  refactor src/auth/session.ts so the token refresh lives in one place…   28 tools
┊ Comes back your try of 11:20: 1 prompt · 1 reply · 9 tool calls
┊ first      ❯ 6 refactor src/auth/session.ts so the token refresh lives in one place. keep the pub…
┊ last       get() is sync again. The public API of SessionStore is the same as at 10:15. 44 tests …
┊ Goes away  prompts 6 to 9 · 4 replies · 61 tool calls. They are saved first.
┊ Stays      all files, as they are now
╰ Enter undo · Esc close · ↓ select
`),
    )
  })

  test("scene 10 frame 2: the queue part goes away whole", () => {
    expect(plain(stopQuestion, 120, 40)).toEqual(
      lines(`
↶ Rewind to prompt 21 of 21 · 15:10 · nothing removed yet · ● turn running · edited
┊ Goes away  the reply so far · 26 tool calls · the running turn stops first
┊ first      I split the work: A9 takes refresh, A10 takes logout, A11 writes the tests.
┊ last       logout.ts has the limiter too. I wait for A9, A10 and A11.
┊ Stays      3 files edited: refresh.ts, limiter.ts, logout.ts
┊            3 Bash commands: not tracked · ● A9, A10, A11 still run
╰ ⚠ Stop the running turn? Enter stop, rewind and send · Esc back
`),
    )
  })
})

const LIST_80 = `
Rewind · 6/9 · ↓4
┊   9  11:12  run the full suite and update docs/atuh.md           7 tools
┊   8  10:58  add logout tests with a sub-agent, and put a tas…   12 tools    +1
┊   7  10:41  the 3 failing tests are in session.test.ts, fix …   14 tools    +1
▌   6  10:15  refactor src/auth/session.ts so the token refres…   28 tools
┊   5  09:58  run the tests and show me what fails                 3 tools    +1
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() asyn…
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did…
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`

describe("design frames at 80 columns", () => {
  test("scene 9 frame 1: the list", () => {
    expect(frameOf(scene2, 80, 24)).toEqual(lines(LIST_80))
  })

  test("scene 9 frame 3: the undo list", () => {
    const view: RewindPanelView = {
      ...undo,
      strip: undo.strip.map((row) =>
        row.label === "Goes away"
          ? value("Goes away", "your try of 11:20: 1 prompt", "1 reply. It is saved first.")
          : row,
      ),
    }
    expect(frameOf(view, 80, 24)).toEqual(
      lines(`
Rewind · removed chat · ↓2
▌   ↶  11:20  removed chat · prompts 6 to 9 · 4 replies
┊   6  11:20  refactor src/auth/session.ts so the token refres…    9 tools    +1
┊   5  09:58  run the tests and show me what fails                 3 tools    +1
┊   4  09:33  fix the cookie name in middleware.ts                 5 tools
┊   3  09:21  [Image 1] the login page shows this error after …    3 tools
┊ Comes back 4 prompts · 4 replies · 61 tool calls, from 10:15 to 11:18
┊ first      ❯ 6 refactor src/auth/session.ts so the token refresh lives in one…
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did…
┊ Goes away  your try of 11:20: 1 prompt · 1 reply. It is saved first.
┊ Stays      all files, as they are now: 2 edited after the rewind
╰ Enter undo · Esc close · ↓ select
`),
    )
  })

  test("scene 12 frame 1: the chat changed", () => {
    expect(frameOf(changed, 80, 24)).toEqual(
      lines(`
✘ Not rewound. The chat changed at the same time. Nothing was removed.
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 3 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() asyn…
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file did…
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · 1 task added
┊ Your draft also check the logout path for the same bug
╰ Enter try again · Esc back to the list
`),
    )
  })

  test("scene 12 frame 3: the target is gone", () => {
    expect(frameOf(gone, 80, 24)).toEqual(
      lines(`
⚠ Prompt 9 is no longer in the chat. Nothing was removed.
┊ Another window of this session changed the chat while you edited.
┊ Your text is kept. It stays in the editor as a draft.
┊
┊
┊
┊ Your draft also check the logout path for the same bug
╰ Esc back to the list
`),
    )
  })
})

const LIST_50 = `
Rewind · 6/9 · ↑2 ↓4
┊   7  the 3 failing tests are in session.t…    +1
▌   6  refactor src/auth/session.ts so the …
┊   5  run the tests and show me what fails     +1
┊ Goes away  3 prompts · 4 replies · 2 not typed
┊ first      I moved the refresh to refresh.ts an…
┊ last       Done. 44 tests pass. I created docs/…
┊ Stays      6 files · 4 Bash · ● A4 runs
╰ Enter edit · Esc close · ↑↓ select · → more
`
const list50: RewindPanelView = {
  ...scene2,
  title: { text: "Rewind · 6/9 · ↑2 ↓4", tone: "normal" },
  strip: SHORT_6,
}
const staged50: RewindPanelView = {
  ...staged,
  title: { text: "↶ Rewind to prompt 6 of 9 · nothing removed yet", tone: "normal" },
  strip: [
    ...SHORT_6.slice(0, 3),
    value("Stays", "6 files", "4 Bash", { text: "● A4 runs", tone: "sky" }, "draft"),
  ],
}

describe("design frames at 50 columns and 15 rows", () => {
  test("scene 9 frame 4: the list", () => {
    expect(frameOf(list50, 50, 15)).toEqual(lines(LIST_50))
  })

  test("scene 9 frame 5: the staged band", () => {
    expect(frameOf(staged50, 50, 15)).toEqual(
      lines(`
↶ Rewind to prompt 6 of 9 · nothing removed yet
┊ Goes away  3 prompts · 4 replies · 2 not typed
┊ first      I moved the refresh to refresh.ts an…
┊ last       Done. 44 tests pass. I created docs/…
┊ Stays      6 files · 4 Bash · ● A4 runs · draft
╰ Enter rewind and send · Esc back to the list
`),
    )
  })

  // Errata 9: the strip has `first`, so only the other rows are those of the frame.
  test("scene 9 frame 7: the list rows of the undo", () => {
    const view: RewindPanelView = {
      ...undo,
      title: { text: "Rewind · removed chat · ↓4", tone: "normal" },
      strip: [
        value("Comes back", "4 prompts", "4 replies, from 10:15"),
        reply("first", FIRST_6),
        reply("last", LAST_9),
        value("Stays", "all files, as they are now"),
      ],
    }
    expect(frameOf(view, 50, 15)).toEqual(
      lines(`
Rewind · removed chat · ↓4
▌   ↶  removed chat · prompts 6 to 9
┊   6  refactor src/auth/session.ts so the …    +1
┊   5  run the tests and show me what fails     +1
┊ Comes back 4 prompts · 4 replies, from 10:15
┊ first      I moved the refresh to refresh.ts an…
┊ last       Done. 44 tests pass. I created docs/…
┊ Stays      all files, as they are now
╰ Enter undo · Esc close · ↓ select
`),
    )
  })
})

describe("real sizes, with the last column free", () => {
  test("80x24 gives the frame with 1 cell less of text", () => {
    expect(plain(scene2, 80, 24)).toEqual(
      lines(`
Rewind · 6/9 · ↓4
┊   9  11:12  run the full suite and update docs/atuh.md          7 tools
┊   8  10:58  add logout tests with a sub-agent, and put a ta…   12 tools    +1
┊   7  10:41  the 3 failing tests are in session.test.ts, fix…   14 tools    +1
▌   6  10:15  refactor src/auth/session.ts so the token refre…   28 tools
┊   5  09:58  run the tests and show me what fails                3 tools    +1
┊ Goes away  3 later prompts · 4 replies · 61 tool calls · 2 not typed
┊ first      I moved the refresh to refresh.ts and made SessionStore.get() asy…
┊ last       Done. 44 tests pass. I created docs/atuh.md, because that file di…
┊ Stays      6 files edited: session.ts, refresh.ts, middleware.ts +3
┊            4 Bash commands: not tracked · ● A4 logout-tests still runs
╰ Enter edit · Esc close · ↑↓ select · → more · Tab show all · type to filter
`),
    )
  })

  test("50x15 gives the frame with 1 cell less of text", () => {
    expect(plain(list50, 50, 15)).toEqual(
      lines(`
Rewind · 6/9 · ↑2 ↓4
┊   7  the 3 failing tests are in session.…    +1
▌   6  refactor src/auth/session.ts so the…
┊   5  run the tests and show me what fails    +1
┊ Goes away  3 prompts · 4 replies · 2 not typed
┊ first      I moved the refresh to refresh.ts a…
┊ last       Done. 44 tests pass. I created docs…
┊ Stays      6 files · 4 Bash · ● A4 runs
╰ Enter edit · Esc close · ↑↓ select · → more
`),
    )
  })

  const lists = { scene1, scene2, filtered, showAll, image, undo, redo, running, actions, loading }
  const bands = { staged, imageStaged, question, stopQuestion, changed, gone }
  for (const [columns, rows] of [
    [120, 40],
    [80, 24],
    [50, 15],
  ]) {
    const short = rows < 20
    for (const [name, view] of Object.entries({ ...lists, ...bands })) {
      test(`${name} at ${columns}x${rows} keeps its height and width`, () => {
        const drawn = renderRewindPanel(view, columns, rows)
        const staged = short ? 6 : view.draftRow ? 8 : 7
        expect(drawn).toHaveLength(name in lists ? (short ? 9 : 12) : staged)
        for (const line of drawn) {
          expect(displayWidth(line)).toBeLessThanOrEqual(Math.min(columns - 1, 100))
        }
      })
    }
  }
})
