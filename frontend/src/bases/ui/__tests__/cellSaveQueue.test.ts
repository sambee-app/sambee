import { expect, it, vi } from "vitest";
import { type CellSave, CellSaveQueue } from "../../cellSaveQueue";

const edit = (requestId: number, columnId: string, value: string): CellSave => ({
  requestId,
  rowId: "Alpha.md",
  columnId,
  value: { type: "text", value },
});

it("saves in order, skips values that were replaced while they waited, and continues after an error", async () => {
  const pending: { edit: CellSave; resolve: () => void; reject: (error: Error) => void }[] = [];
  const report = vi.fn();
  const queue = new CellSaveQueue((next) => new Promise((resolve, reject) => pending.push({ edit: next, resolve, reject })), report);

  queue.add(edit(1, "status", "a"));
  queue.add(edit(2, "status", "b"));
  queue.add(edit(3, "owner", "c"));
  queue.add(edit(4, "status", "d"));
  expect(pending).toHaveLength(1);

  pending[0]?.reject(new Error("locked"));
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(report).toHaveBeenLastCalledWith([1], false);
  expect(pending[1]?.edit).toEqual(edit(4, "status", "d"));

  pending[1]?.resolve();
  await vi.waitFor(() => expect(pending).toHaveLength(3));
  expect(report).toHaveBeenLastCalledWith([2, 4], true);

  pending[2]?.resolve();
  await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith([3], true));
});
