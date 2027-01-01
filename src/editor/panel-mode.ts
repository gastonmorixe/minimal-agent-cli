/**
 * The panel mode of an editor overlay. A modal hides the prompt and takes each
 * key. A panel keeps the prompt on the screen, and its key mode tells where
 * the keys go.
 *
 * Wave 0: only the types. WP-L2 writes the draft logic and the row budget here.
 *
 * @module editor/panel-mode
 */

/**
 * Where the keys go while a panel is open.
 *
 * 1. `panel`: to the key hook. The buffer is empty and the saved draft is dim.
 * 2. `editor`: to the editor. `Enter` and `Esc` go to the hook first.
 * 3. `none`: as with no overlay. The panel rows still draw.
 */
export type PanelKeys = "panel" | "editor" | "none"

/** The options of an overlay open. */
export interface OverlayOpts {
  /** Absent is `modal`. */
  mode?: "modal" | "panel"
  /** Only for the mode `panel`. */
  keys?: PanelKeys
}

/** The draft of the user while a panel is open, with its cursor. */
export interface SavedDraft {
  text: string
  row: number
  col: number
}
