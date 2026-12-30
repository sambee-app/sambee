import { cellKey } from "./protocol";
import type { CellValue } from "./values";

export interface CellSave {
  requestId: number;
  rowId: string;
  columnId: string;
  value: CellValue;
}

/**
 * Saves cells one after another, in the order of the edits, while the user continues to work. A value that waits is
 * replaced by a newer value of the same cell, because only the last one is necessary in the note.
 */
export class CellSaveQueue {
  private readonly waiting: { edit: CellSave; requestIds: number[] }[] = [];
  private running = false;

  constructor(
    private readonly save: (edit: CellSave) => Promise<void>,
    /** `requestIds` contains all edits that this save included. */
    private readonly report: (requestIds: readonly number[], saved: boolean) => void
  ) {}

  add(edit: CellSave): void {
    const key = cellKey(edit.rowId, edit.columnId);
    const same = this.waiting.find(({ edit: other }) => cellKey(other.rowId, other.columnId) === key);
    if (same) {
      same.edit = edit;
      same.requestIds.push(edit.requestId);
    } else {
      this.waiting.push({ edit, requestIds: [edit.requestId] });
    }
    if (!this.running) void this.run();
  }

  private async run(): Promise<void> {
    this.running = true;
    for (let next = this.waiting.shift(); next; next = this.waiting.shift()) {
      let saved = true;
      try {
        await this.save(next.edit);
      } catch {
        // The table marks the cell. One failed save must not stop the others.
        saved = false;
      }
      this.report(next.requestIds, saved);
    }
    this.running = false;
  }
}
