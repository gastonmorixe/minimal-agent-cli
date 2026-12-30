import { liveAreaRowBudget } from "../ui/live-area-fit.ts"
import { type PickerView, pickerConfirmationBlocked, renderPickerView } from "../ui/picker-view.ts"
import { readViewport, type Viewport } from "../ui/viewport.ts"
import {
  FOOTER_LAYER_ARMED,
  FOOTER_LAYER_DEFAULT,
  FOOTER_LAYER_OVERLAY,
  FOOTER_PRIORITY_OVERLAY,
  type FooterLayer,
  type FooterLayerId,
  type SetFooterLayerOptions,
} from "./types.ts"

/** Use the editor output first, then the shared viewport fallback. */
function geometry(output: Viewport) {
  const { rows = 24, columns = 80 } = readViewport(output)
  return { rows, columns, budget: liveAreaRowBudget(rows) }
}

/** Maintains composited footer layers and repaints only when visible output changes. */
export class FooterLayers {
  private readonly layers = new Map<FooterLayerId, FooterLayer>()
  private winner: FooterLayer | undefined
  private picker: PickerView | null = null

  /** Only the default footer can give up secondary rows to retain its last row. */
  get isDefault(): boolean {
    return this.winner?.id === FOOTER_LAYER_DEFAULT && !this.visiblePicker
  }

  /** The visible selection can claim Enter instead of the typed command. */
  get selectedId(): string | undefined {
    const view = this.visiblePicker
    return view?.rows[view.selected]?.id
  }

  private get visiblePicker(): PickerView | null {
    return (this.winner?.priority ?? 0) > FOOTER_PRIORITY_OVERLAY ? null : this.picker
  }

  constructor(private readonly onChange: () => void) {}

  /** Keep the model, not its current rendering. Owner changes already request a paint. */
  setPicker(view: PickerView | null, quiet = false): void {
    if (view === this.picker) return
    const previous = this.visiblePicker
    this.picker = view
    if (!quiet && previous !== this.visiblePicker) this.onChange()
  }

  set(id: FooterLayerId, lines: string[], opts?: SetFooterLayerOptions): void {
    const previous = this.layers.get(id)
    const priority = opts?.priority ?? previous?.priority ?? 0
    if (lines.length === 0) {
      if (!previous) return
      this.layers.delete(id)
    } else {
      const unchanged =
        previous?.priority === priority &&
        previous.lines.length === lines.length &&
        previous.lines.every((line, index) => line === lines[index])
      if (unchanged) return
      this.layers.set(id, { id, priority, lines: [...lines] })
    }
    this.changed(id)
  }

  /**
   * Set a layer and recompose WITHOUT the change callback (no repaint). The
   * caller paints later (the paste status row uses the paste paint coalesce).
   */
  setQuiet(id: FooterLayerId, lines: string[], priority: number): void {
    if (lines.length === 0) this.layers.delete(id)
    else this.layers.set(id, { id, priority, lines: [...lines] })
    this.winner = this.best()
  }

  clear(id: FooterLayerId): void {
    if (!this.layers.delete(id)) return
    this.changed(id)
  }

  /** Keep at least one selected item above the identity row. */
  private pickerSpace(budget: number, modal: boolean) {
    const identity =
      modal || budget < 3 ? undefined : this.layers.get(FOOTER_LAYER_DEFAULT)?.lines.at(-1)
    const rows = budget - Number(!modal) - Number(identity !== undefined)
    return { rows, identity }
  }

  /** Reject a hidden destructive action, including during a pending resize. */
  blocksEnter(output: Viewport, modal: boolean, resizing: boolean): boolean {
    const view = this.picker
    if (!view?.rows[view.selected]?.confirm) return false
    if (resizing || !this.visiblePicker) return true
    const { columns, budget } = geometry(output)
    return pickerConfirmationBlocked(view, columns, this.pickerSpace(budget, modal).rows)
  }

  /** Render at the current geometry without changing layers or requesting a paint. */
  compose(output: Viewport, modal: boolean, editing = false) {
    const { columns, rows, budget } = geometry(output)
    const picker = this.visiblePicker
    if (picker) {
      const space = this.pickerSpace(budget, modal)
      const lines = renderPickerView(picker, columns, space.rows)
      if (space.identity !== undefined) lines.push(space.identity)
      return { lines, pinned: true, rows, budget }
    }
    // Inline overlays put primary actions first. Keep the cursor row and let
    // the layout drop spacing and status rows before it drops these actions.
    if (editing && !modal && this.winner?.id === FOOTER_LAYER_OVERLAY) {
      return { lines: this.winner.lines.slice(0, budget - 1), pinned: true, rows, budget }
    }
    const pinned = this.winner?.id === FOOTER_LAYER_ARMED
    const lines = this.winner ? [...this.winner.lines] : []
    return { lines, pinned, rows: pinned ? rows : output.rows, budget: pinned ? budget : Infinity }
  }

  private best(): FooterLayer | undefined {
    let best: FooterLayer | undefined
    for (const layer of this.layers.values()) {
      if (layer.lines.length > 0 && (!best || layer.priority > best.priority)) best = layer
    }
    return best
  }

  private changed(id: FooterLayerId): void {
    const previous = this.winner
    const wasDefault = this.isDefault
    const picker = this.visiblePicker
    this.winner = this.best()
    if (picker || this.visiblePicker) {
      if (picker !== this.visiblePicker || id === FOOTER_LAYER_DEFAULT) this.onChange()
      return
    }
    if (this.winner === previous) return
    const next = this.winner?.lines ?? []
    if (
      wasDefault === this.isDefault &&
      next.length === previous?.lines.length &&
      next.every((line, index) => line === previous.lines[index])
    )
      return
    this.onChange()
  }
}
