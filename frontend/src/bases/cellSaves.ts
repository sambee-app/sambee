import type { RawValue } from "./baseEdits";
import type { PropertySource } from "./notes/editProperties";
import { type CellId, cellKey } from "./protocol";
import type { PropertyWrite, PropertyWriteProblem, PropertyWriteResult, WriteProperty } from "./writeNoteProperty";

export interface CellSave extends CellId {
  requestId: number;
  /** Name of the property. */
  name: string;
  value: RawValue;
  /** The value before this edit. */
  previous: RawValue;
  /** Another program changed the value before the user edited it. The user must decide before a write. */
  outdated: boolean;
  /** The edit that this one reverses. */
  undoOf?: number;
}

/** The newest value of a cell that the note does not contain yet. */
interface UnsavedCell extends CellId {
  name: string;
  value: RawValue;
  /** The value that the note must still have. */
  expected: RawValue;
  requestIds: number[];
  undoOf: number | undefined;
  replace: boolean;
  failed: boolean;
}

export interface CellSaved extends CellId {
  /** All edits that this save included. */
  requestIds: readonly number[];
  value: RawValue;
  replaced: RawValue;
}

export interface CellNotSaved extends CellId {
  requestIds: readonly number[];
  name: string;
  problem: PropertyWriteProblem;
}

interface CellSavesOptions {
  write: WriteProperty;
  onSaved: (saved: CellSaved) => void;
  onFailed: (failed: CellNotSaved) => void;
}

/**
 * Saves cells one after another, in the order of the edits, while the user continues to work. A value that waits is
 * replaced by a newer value of the same cell, because only the last one is necessary in the note.
 */
export class CellSaves {
  private readonly cells = new Map<string, UnsavedCell>();
  private readonly waiting: string[] = [];
  private running: Promise<void> | null = null;
  /** The text of a property before a save, by the first edit of the save. */
  private readonly originals = new Map<number, PropertySource>();

  constructor(private readonly options: CellSavesOptions) {}

  get unsaved(): readonly (CellId & { value: RawValue })[] {
    return [...this.cells.values()].map(({ rowId, columnId, value }) => ({ rowId, columnId, value }));
  }

  /** Cells that wait for a decision of the user. */
  get failed(): readonly CellId[] {
    return [...this.cells.values()].filter(({ failed }) => failed);
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** Ends when no save waits or runs. */
  async settled(): Promise<void> {
    while (this.running) await this.running;
  }

  add({ requestId, rowId, columnId, name, value, previous, outdated, undoOf }: CellSave): void {
    const key = cellKey(rowId, columnId);
    const known = this.cells.get(key);
    const cell: UnsavedCell = {
      rowId,
      columnId,
      name,
      value,
      // Until a save ends, the note has the value from before the first edit.
      expected: known ? known.expected : previous,
      requestIds: [...(known?.requestIds ?? []), requestId],
      undoOf,
      replace: false,
      failed: outdated,
    };
    this.cells.set(key, cell);
    if (outdated) this.options.onFailed({ ...cell, problem: { kind: "changed", value: previous } });
    else this.enqueue(key);
  }

  /** Tries to save a failed value again. */
  retry(id: CellId, { replace }: { replace: boolean }): void {
    const key = cellKey(id.rowId, id.columnId);
    const cell = this.cells.get(key);
    if (!cell?.failed) return;
    this.cells.set(key, { ...cell, replace, failed: false });
    this.enqueue(key);
  }

  /** Gives up a failed value. */
  discard({ rowId, columnId }: CellId): void {
    const key = cellKey(rowId, columnId);
    if (this.cells.get(key)?.failed) this.cells.delete(key);
  }

  private enqueue(key: string): void {
    if (!this.waiting.includes(key)) this.waiting.push(key);
    this.running ??= this.run();
  }

  private async run(): Promise<void> {
    // The caller must know the promise before the first save ends.
    await Promise.resolve();
    try {
      for (let key = this.waiting.shift(); key !== undefined; key = this.waiting.shift()) {
        const cell = this.cells.get(key);
        if (cell && !cell.failed) this.finish(key, cell, await this.save(cell));
      }
    } finally {
      this.running = null;
    }
  }

  private save({ rowId, name, value, expected, replace, undoOf }: UnsavedCell): Promise<PropertyWriteResult> {
    const write: PropertyWrite = {
      path: rowId,
      name,
      value,
      expected,
      replace,
      restore: undoOf === undefined ? null : (this.originals.get(undoOf) ?? null),
    };
    return this.options.write(write);
  }

  private finish(key: string, cell: UnsavedCell, result: PropertyWriteResult): void {
    const current = this.cells.get(key);
    // The user changed the cell again while its save was running.
    const newer = current && current !== cell ? current : null;
    if (result.status === "saved") {
      const [first] = cell.requestIds;
      if (first !== undefined && result.original) this.originals.set(first, result.original);
      if (newer) {
        const requestIds = newer.requestIds.filter((id) => !cell.requestIds.includes(id));
        this.cells.set(key, { ...newer, expected: cell.value, requestIds });
      } else {
        this.cells.delete(key);
      }
      this.options.onSaved({ ...cell, replaced: result.replaced });
      return;
    }
    // The newer value is saved next, so the problem of the older one does not matter.
    if (newer) return;
    this.cells.set(key, { ...cell, failed: true });
    this.options.onFailed({ ...cell, problem: result.problem });
  }
}
