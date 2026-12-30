---
title: Live-area layout
created_at: "2026-05-27T10:14:30.725679000-0400"
updated_at: "2026-11-30T21:00:00-0500"
tags: [tui, layout, status-row, footer-layers, indicator, frame-clock]
taillog:
 - "2026-11-30T21:00:00-0500 | Frame clock: one wall-aligned timer, one batched paint per frame, ctx.nowMs for slots, no tree fade"
 - "2026-11-13T17:43:59-0500 | Height budget: maxLiveHeight limits the editor rows only, the compositor clips the whole frame"
 - "2026-05-27T10:14:30.725679000-0400 | Initial: row-by-row layout, cursor math, footer-layer priorities"
---

# Live-area layout

The compositor takes an array of strings. The shape of that array is decided by `EditorController.repaint()` around line 2040 of `src/editor-controller.ts`. This chapter documents the layout.

## Top-to-bottom

```
LIVE AREA INTERNAL LAYOUT  (built by EditorController.repaint)
--------------------------------------------------------------------------------------------

  segment              span         contributor
--------------------------------------------------------------------------------------------
  statusLine            0 or 1 row      setStatus(); cleared = blank row if reserved
  decorationLines       0..N rows       setDecoration(); queue display, etc.
  gap   ['', '']        0 or 2 rows     blank gap, only when status is FILLED
  indicatorLine?        0 or 1 row      '^ N more lines' when buffer scrolled
  editor lines          1..N rows       EditorRenderer.render(buf) with wrap
  footerSpacer ''       0 or 1 row      only when footer is present
  composedFooter        0..N rows       highest-priority non-empty layer wins
--------------------------------------------------------------------------------------------

cursor offset = (statusRows + decorationRows) + statusGapRows
                + indicatorOffset  + editorRowInWindow

FooterLayer priorities:
  DEFAULT  =   0   (quota / diagnostic ambient line)
  OVERLAY  =  50   (slash menu, plugin overlays)
  ARMED    = 100   (armed-quit confirm modal)
```

## Each segment in detail

### Status row

```ts
controller.setStatus(text: string | null): void
```

- `null` = clear.
- Non-null with non-empty content = show.
- Once a status has ever been set in a session, the row stays *reserved* (rendered as blank when cleared) so clearing the status doesn't move the prompt up by a row. `statusRowReserved` is the latch.
- Truncated to `cols` so a too-long status never wraps and bumps the editor.

Typical content: spinner glyph + state label + elapsed seconds + token count.

The tool tree also paints here (`src/ui/status/tool-tree.ts`). Its dots blink `●` / `○` one frame per second, the same as the Jobs and fleet widgets. There is no truecolor fade.

## Frame clock and batched paints

All live text that shows a time (the status row `Thinking (3s)`, the tool tree times and blink, the clocks of the plugin slots) changes on one wall-aligned grid. `src/ui/frame-clock.ts` owns it:

- One host timer for the whole live area. Each arm computes the next due time from `now()`, so the grid does not drift and a stall (event loop, SIGTSTP) does not cause a burst. After a stall each subscriber gets one frame, at the latest boundary.
- A frame has one logical time `T` (epoch ms). For 1 Hz content `T` is a whole second. Sub-second spinner frames use a period that divides 1000 (125, 200, 250, 500 ms), on the same grid.
- Commit at `T + 5 ms`: all subscribers of the frame paint inside one `editor.batch()`, so the compositor writes one frame.
- Prefetch at `T - 400 ms`: a slot handler starts its IO early, with `ctx.nowMs = T`, so its result is ready for the commit.
- Idle: no subscriber, no timer. The status controller subscribes only while a status row or a tool call shows. The scheduler subscribes one entry per slot.
- Event paints (a bus update, a call start or end, a `refreshOn` event) render with `renderNow()`, the real time floored to the second. So a clock never shows a second before the frame of that second has started, and it never goes back.

The cost: a clock lags the true elapsed time by up to 999 ms. All clocks agree, and each steps by exactly +1.

### `editor.batch(fn)`

`EditorController.batch(fn)` holds the live-area repaints of `fn` (`src/editor/live-batch.ts`). Inside a batch, `setStatus`, `setFooterLines` (and each footer layer) and `setDecorationLines` only store their rows and mark the frame dirty. One `repaint()` runs when the outer batch ends. Batches nest (a depth counter). Stream and scrollback writes do not go through the batch, so the order of the scrollback bytes does not change.

### Decoration rows

```ts
controller.setDecoration(lines: string[]): void
```

A small N-line band between status and editor. Used by features that want a persistent display above the prompt without claiming the status row (queue overview, etc.).

### Gap

Two blank rows between status/decoration and editor when status is *filled*. The reason is purely cosmetic - keeps the busy state readable without butting against the prompt's `❯ `. When status is reserved-but-blank (after a clear), the gap is collapsed to zero rows.

### Scroll indicator

When the editor buffer is taller than the editor's share of `maxLiveHeight`, `EditorController.repaint` runs a viewport algorithm:

1. Compute a window `[vTop, windowEnd)` of logical lines that fits the budget.
2. If `vTop > 0` and budget ≥ 2, *reserve one row* for an indicator above content rows. The cursor will never land on the indicator.
3. With budget = 1, fall back to "indicator REPLACES the single editor row" (degraded but never wraps).

The indicator carries the active mode's prompt prefix and a label:

```
❯ ──────────────────────────────────────── ^ 12 more lines
```

Three forms, picked by width (preferring mode visibility):

| Condition | Form |
|---|---|
| `w >= promptW + labelW + 3` | `❯ <dashes> ^ N more lines` (full) |
| `w >= promptW + labelW` | `❯^ N more lines` (no dash room) |
| else | ` ^ N more lines` (bare; prompt doesn't fit) |

This is also the *only* place the user can read off the active mode while the buffer is scrolled. Visible content rows below the indicator render with the continuation prompt (`  `), which carries no mode info.

### Editor lines

`EditorRenderer.render(buf, {firstRow: vTop, rowCount: editorWindow, columns: cols})` returns `{lines, cursor}`. Long logical lines are pre-wrapped into chunks ≤ `cols` wide, and the cursor is in PHYSICAL (post-wrap) coordinates.

When `columns` is omitted (non-TTY tests, edge cases), one physical row per logical line is emitted and the cursor column is the raw `prompt + buf.col` - legacy MVP behavior; relies on terminal-side wrap and breaks cursor placement for wrapped lines.

### Footer spacer + composed footer

Footer is a **priority-stacked layer system**. Three canonical layer ids ship in the source:

```ts
FOOTER_LAYER_DEFAULT  = "default"     // priority 0
FOOTER_LAYER_OVERLAY  = "overlay"     // priority 50
FOOTER_LAYER_ARMED    = "armed-quit"  // priority 100
```

Producers register lines with:

```ts
controller.setFooterLayer(id, lines, { priority })
controller.clearFooterLayer(id)
```

`composeFooter()` picks the **highest-priority non-empty layer** and returns its full `lines` array. Multi-line layers compose correctly.

Why this exists (Bug 2801 from source comment): two producers both writing through a `setFooterLines` getter/setter stomped each other on every refresh. The layer system gives each producer a stable id and lets the renderer pick a winner without producers having to coordinate.

Examples of producers:

| Producer | Layer | Why |
|---|---|---|
| Diagnostics, widgets and status bar | `FOOTER_LAYER_DEFAULT` (0) | ambient information |
| Slash menu, plugin overlays | `FOOTER_LAYER_OVERLAY` (50) | obscures quota while open |
| Armed-quit confirm modal | `FOOTER_LAYER_ARMED` (100) | critical, obscures even the overlay |

The default footer drops its blank spacer when height is tight. The editor cursor row takes priority over the last footer row.

### Status bar

A footer module can keep its default text handler and also export `footerPartsV1(ctx)`. This CLI opt-in needs no manifest change. Return `null` or an array of `{ role, variants }`. Use `quota`, `context`, `model` or `extra` for the role. Supply complete single-line strings from most detailed to most compact.

The CLI rejects a part if any variant is blank, too long or contains unsafe controls. It accepts numeric SGR styles, sanitizes selected text and resets styles before the status row. Other text widgets keep separate rows above it. The CLI sanitizes those rows too.

At REPL startup the CLI reads `statusBar.segments` from `config.jsonc`. The default display order is `quota`, `context`, `model`, `sid`. Omit a segment to hide it. `extra` belongs to `quota`. The CLI supplies the short session ID and optional agent name before plugin results arrive, even without a quota slot. Structured slots skip the manifest placeholder. Resize refits cached parts without calling their handlers.

When space is tight, the CLI reserves space for the short identity if enabled, then favors a model hint over graphs. This priority does not change the configured display order or the layout when all fields fit. It leaves a wrap cell and skips fields that cannot fit. At very small widths it can shorten the name or show only a marked ID prefix.

Without a session ID, with `statusBar.script` or `MINIMAL_AGENT_QUOTA_OVERFLOW=wrap`, or with a legacy `quota-status` footer that already supplies identity, the CLI uses text handlers for all slots.

## Cursor math

Given the layout above, the final cursor row inside the live area is:

```ts
finalCursor.row =
    statusRows               // = (statusReserved ? 1 : 0) + decorationRows
  + statusGapRows            // = statusReserved ? 1 : 0
  + indicatorOffset          // = actualNeedSeparate ? 1 : 0
  + editorCursorRowInWindow  // from EditorRenderer.render, 0-based
```

`finalCursor.col` is just the editor's reported col (prompt width is already baked into the rendered line widths).

## Host viewport and plugin layout

The CLI injects `ctx.tui` into optional `ui.setup` modules and each live-area module call, including `footerPartsV1`. Setup can retain a reader for later renders. Do not cache the initial size. The CLI extension `ctx.tui.readViewport()` returns `columns` and `rows` in cells. It checks the injected output or live TTY first, then `COLUMNS` and `LINES` independently. An absent dimension means no known limit. The legacy `ctx.tui.columns` getter instead returns `80` when width is unknown.

Prefer a declarative view. If a plugin needs dimensions, pass the host values to its renderer. Do not read process stream dimensions, `getWindowSize()`, `COLUMNS` or `LINES` directly. The plugins repo enforces `host-boundary/no-host-display-size` in `.oxlintrc.json` for `ma-*-plugin/**` and `ma-*-kit/**`. The override excludes test, spec and fixture files, test and fixture directories, `scripts` directories and `build.{js,ts,mjs,mts}`.

### Shared picker

Completions use `editor.footer.set` with `source` and `completion`. Only the active overlay owner can set a modal with `editor.picker.set`. Both use `PickerView`: the plugin supplies rows with stable IDs, a selected index, title and action hints. The CLI sanitizes display text, preserves IDs and refits the selection on resize. A completion cannot replace an active modal.

Only modal rows can set `confirm: true`. The editor blocks `Enter` when the selected action or footer warning does not fit. Navigation still works. `src/editor-controller.picker.test.ts` checks that a narrow view and a short view both block `Enter`, then a larger view shows the warning and forwards `Enter`.

## Height budget and viewport scrolling

`maxLiveHeight` sets the editor's working budget. `repaint()` subtracts decorations, status and footer space and keeps at least one editor row. The default footer and picker also fit the viewport before the compositor applies its final limit. See "Viewport fit" in chapter 01.

The editor computes the window in two passes:

- Pass 1: try to fit `[vTop..windowEnd]` around the cursor in `editorBudget` physical rows.
- Pass 2: if `vTop > 0` and budget ≥ 2, reserve a row for the indicator and recompute with `editorBudget - 1`.

When the buffer is shorter than budget, `vTop = 0` and no indicator is needed.
