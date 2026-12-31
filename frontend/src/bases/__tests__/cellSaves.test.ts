import { beforeEach, expect, it } from "vitest";
import { type CellNotSaved, type CellSave, type CellSaved, CellSaves } from "../cellSaves";
import type { PropertyWrite, PropertyWriteResult } from "../writeNoteProperty";

const ORIGINAL = { places: [{ lines: "status: 'Open'", value: "Open" }], block: true };
const SAVED: PropertyWriteResult = { status: "saved", replaced: "Open", original: ORIGINAL };
const LOCKED: PropertyWriteResult = { status: "failed", problem: { kind: "locked" } };

let writes: PropertyWrite[];
let answers: ((result: PropertyWriteResult) => void)[];
let saved: CellSaved[];
let failed: CellNotSaved[];
let saves: CellSaves;

const edit = (requestId: number, value: string, previous: string, change: Partial<CellSave> = {}): CellSave => ({
  requestId,
  rowId: "A.md",
  columnId: "note.status",
  name: "status",
  value,
  previous,
  outdated: false,
  ...change,
});
const CELL = { rowId: "A.md", columnId: "note.status" };

/** Ends the save that runs now. */
async function answer(result: PropertyWriteResult): Promise<void> {
  await nextTasks();
  answers.shift()?.(result);
  await nextTasks();
}
const nextTasks = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(() => {
  writes = [];
  answers = [];
  saved = [];
  failed = [];
  saves = new CellSaves({
    write: (write) => {
      writes.push(write);
      return new Promise((resolve) => {
        answers.push(resolve);
      });
    },
    onSaved: (result) => saved.push(result),
    onFailed: (result) => failed.push(result),
  });
});

it("saves one cell after another, and only the last value of a cell that waits", async () => {
  saves.add(edit(1, "Planned", "Open"));
  await nextTasks();
  saves.add(edit(2, "x", "", { rowId: "B.md" }));
  saves.add(edit(3, "Waiting", "Planned"));
  saves.add(edit(4, "Done", "Waiting"));
  expect(writes).toHaveLength(1);
  await answer(SAVED);
  await answer(SAVED);
  await answer(SAVED);
  expect(writes.map(({ path, value, expected }) => [path, value, expected])).toEqual([
    ["A.md", "Planned", "Open"],
    ["B.md", "x", ""],
    ["A.md", "Done", "Planned"],
  ]);
  expect(saved.map(({ requestIds }) => requestIds)).toEqual([[1], [2], [3, 4]]);
  expect(saves.unsaved).toEqual([]);
  await saves.settled();
});

it("keeps a failed value, and expects the value of the note in the next save", async () => {
  saves.add(edit(1, "Planned", "Open"));
  await answer(LOCKED);
  expect(failed).toMatchObject([{ requestIds: [1], name: "status", problem: { kind: "locked" } }]);
  expect(saves.failed).toMatchObject([CELL]);
  expect(saves.unsaved).toEqual([{ ...CELL, value: "Planned" }]);

  saves.add(edit(2, "Done", "Planned"));
  await answer(SAVED);
  expect(writes[1]).toMatchObject({ value: "Done", expected: "Open", replace: false });
  expect(saved[0]?.requestIds).toEqual([1, 2]);
  expect(saves.failed).toEqual([]);
});

it("does not report a failure if a newer value waits", async () => {
  saves.add(edit(1, "Planned", "Open"));
  await nextTasks();
  saves.add(edit(2, "Done", "Planned"));
  await answer(LOCKED);
  expect(failed).toEqual([]);
  await answer(SAVED);
  expect(writes[1]).toMatchObject({ value: "Done", expected: "Open" });
});

it("saves again after the user decided", async () => {
  saves.add(edit(1, "Done", "Waiting", { outdated: true }));
  await nextTasks();
  expect(writes).toEqual([]);
  expect(failed).toMatchObject([{ problem: { kind: "changed", value: "Waiting" } }]);
  saves.retry(CELL, { replace: true });
  await answer(SAVED);
  expect(writes[0]).toMatchObject({ value: "Done", replace: true });

  saves.add(edit(2, "Later", "Done"));
  await answer(LOCKED);
  saves.discard(CELL);
  expect(saves.unsaved).toEqual([]);
});

it("restores the original text with undo, also if the save of the edit still runs", async () => {
  saves.add(edit(1, "Done", "Open"));
  await nextTasks();
  saves.add(edit(2, "Open", "Done", { undoOf: 1 }));
  await answer(SAVED);
  await answer({ status: "saved", replaced: "Done", original: null });
  expect(writes[1]).toMatchObject({ value: "Open", expected: "Done", restore: ORIGINAL });
});
