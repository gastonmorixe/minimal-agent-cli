/**
 * The new rewind in the real CLI, with the real plugin and the real core: the
 * list, the staged editor, the cut, the undo, the stop and the queue. Each test
 * looks at the screen, at the session files and at the requests to the model.
 *
 * @module e2e/rewind-repl.e2e.test
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"

import { siblingPluginOrSkip } from "../test-utils/sibling-repo.ts"
import {
  ACT_ENTER_WAIT_MS,
  PROMPTS,
  REWIND_PLUGINS,
  type RewindCli,
  RewindWorld,
} from "./fixtures/rewind-cli.ts"

const TIMEOUT = 60_000
const DOWN = "\x1b[B"
const RIGHT = "\x1b[C"
const ENTER = "\r"
const label = "rewind e2e"
const HAVE_PLUGINS = REWIND_PLUGINS.every((name) => siblingPluginOrSkip(name, { label }))

let world: RewindWorld
beforeEach(() => {
  world = new RewindWorld()
})
afterEach(() => world.stop())

/** Open the list, go to prompt 2 and put it in the editor. */
async function stageSecond(cli: RewindCli): Promise<void> {
  await cli.openList()
  cli.key(DOWN)
  cli.key(DOWN)
  await cli.sees("Rewind · 2/4")
  cli.key(ENTER)
  await cli.sees("Rewind to prompt 2 of 4")
  await cli.until("prompt 2 in the editor", () => cli.editor() === "second question")
}

/** Go back to prompt 2 with the text `second question again`, and wait for the reply. */
async function rewindToSecond(cli: RewindCli): Promise<void> {
  await stageSecond(cli)
  await cli.type(" again")
  await cli.act()
  await cli.printed("reply to: second question again")
}

/** `/undo` from the slash menu: the list opens with the undo row. */
async function openUndo(cli: RewindCli): Promise<void> {
  cli.key("/undo")
  await cli.sees("Bring back the chat that the last rewind removed")
  cli.key(ENTER)
  await cli.sees("Enter undo")
}

/** `/undo`, then `Enter` in the list. */
async function undo(cli: RewindCli, title: string): Promise<void> {
  await openUndo(cli)
  await cli.act()
  await cli.printed(title)
}

describe.skipIf(!HAVE_PLUGINS)("the new rewind in the real CLI", () => {
  test(
    "rewind and send: the cut, the saved copy, the draft, and the new prompt",
    async () => {
      const before = world.raw()
      const cli = await world.start()
      await cli.type("my draft")
      await stageSecond(cli)
      await cli.sees("Your draft my draft")
      expect(world.copies()).toEqual([])
      expect(world.prompts()).toEqual(PROMPTS)

      await cli.type(" again")
      await cli.sees("· edited")
      await cli.act()
      await cli.printed("reply to: second question again")
      await cli.until("the draft", () => cli.editor() === "my draft")

      expect(cli.text()).toContain("↶ Rewound to prompt 2 of 4")
      expect(cli.text().match(/↶ Rewound/g)).toHaveLength(1)
      expect(world.prompts()).toEqual(["first question", "second question again"])
      expect(world.records().filter((record) => record.kind === "history_edit")).toHaveLength(1)
      const [copy = ""] = world.copies()
      expect(world.copies()).toEqual([`${world.sid}-backup-01`])
      expect(world.prompts(copy)).toEqual(PROMPTS)
      // The copy has each record of the chat of before, byte for byte.
      const copied = new Set(world.raw(copy).split("\n"))
      for (const line of before.split("\n").slice(1)) expect(copied.has(line)).toBe(true)
      const counts = { prompts: 3, replies: 3, firstNumber: 2, lastNumber: 4 }
      expect(world.removed()).toMatchObject([{ removedChatId: copy, by: "rewind", ...counts }])
      // The model gets the cut chat and one note.
      expect(world.requests).toHaveLength(1)
      const sent = world.requests[0]?.join("\n") ?? ""
      expect(sent).toContain("first question")
      expect(sent).not.toContain("third question")
      expect(sent).toContain("The user went back to prompt 2.")
    },
    TIMEOUT,
  )

  test(
    "the reflex Esc Esc Enter Enter: one question, and nothing is removed",
    async () => {
      const cli = await world.start()
      await cli.openList()
      const before = world.raw()
      cli.key(ENTER)
      await cli.sees("Rewind to prompt 4 of 4")
      cli.key(ENTER)
      await cli.sees("Send the same prompt again?")
      expect(world.raw()).toBe(before)
      expect(world.copies()).toEqual([])
      expect(world.requests).toEqual([])
    },
    TIMEOUT,
  )

  test(
    "undo, then undo again: each chat comes back, and /undo is not the draft",
    async () => {
      const cli = await world.start()
      await rewindToSecond(cli)
      const tried = world.prompts()

      await undo(cli, "↶ Undo · the chat of")
      expect(world.prompts()).toEqual(PROMPTS)
      await cli.until("an empty editor", () => cli.editor() === "")
      expect(world.records().at(-1)?.kind).toBe("history_restore")

      await undo(cli, "↶ Undo · your try of")
      expect(world.prompts()).toEqual(tried)
      await cli.until("an empty editor", () => cli.editor() === "")
      expect(world.copies()).toHaveLength(3)
      expect(world.removed().map((line) => line.by)).toEqual(["rewind", "undo", "undo"])
      // An undo sends nothing.
      expect(world.requests).toHaveLength(1)
    },
    TIMEOUT,
  )

  test(
    "an Enter that comes at once after the Enter of /undo runs no undo",
    async () => {
      const cli = await world.start()
      await rewindToSecond(cli)
      const before = world.raw()
      await openUndo(cli)
      cli.key(ENTER)
      await Bun.sleep(ACT_ENTER_WAIT_MS)
      expect(world.raw()).toBe(before)
      expect(cli.text()).not.toContain("↶ Undo ·")
      await cli.sees("Enter undo")

      // The wait is over: the same key runs the undo.
      cli.key(ENTER)
      await cli.printed("↶ Undo · the chat of")
      expect(world.prompts()).toEqual(PROMPTS)
    },
    TIMEOUT,
  )

  test(
    "a rewind while a turn runs: one question, the turn stops, the queue runs after the new prompt",
    async () => {
      const cli = await world.start()
      await cli.send("a slow question")
      await cli.printed("still at work")
      await cli.send("queued one")
      await cli.sees("queued · 1")
      await cli.send("queued two")
      await cli.sees("queued · 2")

      await cli.openList()
      await cli.sees("● turn running")
      cli.key(ENTER)
      await cli.sees("Rewind to prompt 5 of 5")
      await cli.until("prompt 5 in the editor", () => cli.editor() === "a slow question")
      cli.key("\x15")
      await cli.until("an empty editor", () => cli.editor() === "")
      await cli.type("a fast question")
      expect(world.requests).toHaveLength(1)
      cli.key(ENTER)
      await cli.sees("Stop the running turn?")
      expect(world.copies()).toEqual([])
      await cli.act()

      await cli.printed("reply to: queued two")
      expect(cli.text()).toContain("↶ Rewound to prompt 5 of 5")
      const sent = ["a fast question", "queued one", "queued two"]
      expect(world.prompts()).toEqual([...PROMPTS, ...sent])
      const last = world.requests.slice(1).map((texts) => texts.at(-1)?.split("\n")[0])
      expect(last).toEqual(sent)
    },
    TIMEOUT,
  )

  test(
    "rewind and stop: nothing is sent, the queue waits, and the next prompt of the user ends the wait",
    async () => {
      const cli = await world.start()
      await cli.send("a slow question")
      await cli.printed("still at work")
      await cli.send("queued one")
      await cli.sees("queued · 1")
      await cli.type("my draft")

      await cli.openList()
      cli.key(RIGHT)
      await cli.sees("Rewind and stop")
      cli.key(DOWN)
      await cli.sees("Enter rewind, send nothing")
      cli.key(ENTER)
      await cli.sees("Stop the running turn?")
      await cli.act()
      await cli.printed("· nothing sent")
      await cli.sees("1 typed prompt held until your next prompt")
      await cli.until("the old prompt", () => cli.editor() === "a slow question")
      await Bun.sleep(500)
      expect(world.requests).toHaveLength(1)
      expect(world.prompts()).toEqual(PROMPTS)

      // An empty editor brings the draft back.
      cli.key("\x15")
      await cli.until("the draft", () => cli.editor() === "my draft")
      cli.key(ENTER)
      await cli.printed("reply to: queued one")
      expect(world.prompts()).toEqual([...PROMPTS, "my draft", "queued one"])
    },
    TIMEOUT,
  )

  test(
    "a resume after rewind and stop: the marker, the note to the model one time, and /undo",
    async () => {
      const first = await world.start()
      await first.openList()
      first.key(RIGHT)
      await first.sees("Rewind and stop")
      first.key(DOWN)
      await first.sees("Enter rewind, send nothing")
      await first.act()
      await first.printed("· nothing sent")
      expect(await first.quit()).toBe(0)

      const cli = await world.start()
      await cli.printed("↶ Rewound to prompt 4")
      await cli.send("after the resume")
      await cli.printed("reply to: after the resume")
      await cli.send("one more")
      await cli.printed("reply to: one more")
      const notes = (texts?: string[]): number =>
        texts?.join("\n").match(/The user went back to prompt 4/g)?.length ?? 0
      expect(world.requests.map(notes)).toEqual([1, 1])
      expect(world.requests[1]?.at(-1)).not.toContain("The user went back")

      await undo(cli, "↶ Undo · the chat of")
      expect(world.prompts()).toEqual(PROMPTS)
    },
    TIMEOUT,
  )

  test(
    "an injected /undo is refused",
    async () => {
      const cli = await world.start()
      await rewindToSecond(cli)
      const before = world.raw()
      await cli.send("/inject-undo")
      await cli.printed("refused /undo from an injected prompt")
      expect(world.raw()).toBe(before)
      expect(world.requests).toHaveLength(1)
    },
    TIMEOUT,
  )

  test(
    "another process rewound the session: the prompt is not sent, and its text stays",
    async () => {
      const old = await world.start()
      const other = await world.start()
      await rewindToSecond(other)
      const before = world.raw()
      await old.send("from the old window")
      await old.printed("Another process rewound this session.")
      await old.until("the text", () => old.editor() === "from the old window")
      expect(world.raw()).toBe(before)
      expect(world.requests).toHaveLength(1)
    },
    TIMEOUT,
  )

  test(
    "the first Esc shows the hint, and a text that ends with /undo is a prompt",
    async () => {
      const cli = await world.start()
      await cli.type("explain")
      cli.key("\x1b")
      await cli.sees("Esc again to rewind")
      // After the time of the double Esc, the next keys are normal text.
      await Bun.sleep(700)
      cli.key(" /undo")
      await cli.sees("Bring back the chat that the last rewind removed")
      cli.key(ENTER)
      await cli.printed("reply to: explain /undo")
      expect(world.prompts()).toEqual([...PROMPTS, "explain /undo"])
      await cli.until("an empty editor", () => cli.editor() === "")
    },
    TIMEOUT,
  )

  test(
    "the slash menu shows /rewind and not the old name",
    async () => {
      const cli = await world.start()
      cli.key("/")
      await cli.sees("Commands and skills")
      cli.key("rewind")
      await cli.sees("Go back to an earlier prompt")
      cli.key("\x15")
      await cli.until("an empty editor", () => cli.editor() === "")
      cli.key("/history")
      await cli.sees("No matches")
    },
    TIMEOUT,
  )

  test(
    "with the switch off: the old list, the old question and the old notice",
    async () => {
      const cli = await world.start("0")
      cli.key("\x1b")
      await Bun.sleep(100)
      cli.key("\x1b")
      await cli.sees("Edit saves a chat backup. Nothing sent.")
      cli.key(DOWN)
      await cli.sees("Rewind · 2/4")
      cli.key(ENTER)
      await cli.sees("↶ REWIND ❯ third question")
      cli.key(" again")
      await cli.sees("third question again")
      cli.key(ENTER)
      await cli.sees("Rewind prompt 3 of 4?")
      cli.key(DOWN)
      await cli.sees("▌ Rewind and send")
      cli.key(ENTER)
      await cli.printed("reply to: third question again")
      expect(cli.text()).toContain("↶ Conversation rewound")
      expect(world.prompts()).toEqual([...PROMPTS.slice(0, 2), "third question again"])
    },
    TIMEOUT,
  )
})
