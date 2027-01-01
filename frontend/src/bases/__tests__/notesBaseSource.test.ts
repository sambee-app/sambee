import { beforeEach, expect, it, type Mock, vi } from "vitest";
import type { ContentProviderRegistry, ExactViewerText } from "../../pages/FileBrowser/contentProviders";
import type { BaseSaveResult, SaveBase } from "../baseFile";
import type { BaseSessionRequest } from "../baseSession";
import type { BaseEdit } from "../editBase";
import type { BaseListener } from "../noteIndexClient";
import type { OpenBase } from "../noteIndexProtocol";
import { NotesBaseSource } from "../notesBaseSource";
import type { BaseRequest, BaseResponse } from "../protocol";
import type { PropertyWrite, PropertyWriteResult } from "../writeNoteProperty";

const worker = vi.hoisted(() => ({
  bases: new Map<number, unknown>(),
  opened: [] as unknown[],
  requests: [] as unknown[],
  changedNotes: [] as string[],
  readText: vi.fn(),
}));

vi.mock("../noteIndexClient", () => ({
  noteIndexClient: {
    addBase: (listener: unknown) => {
      const baseId = worker.opened.length + 1;
      worker.bases.set(baseId, listener);
      return baseId;
    },
    openBase: (baseId: number, base: unknown) => worker.opened.push({ baseId, base }),
    postToBase: (_baseId: number, request: unknown) => worker.requests.push(request),
    closeBase: (baseId: number) => worker.bases.delete(baseId),
    noteChanged: ({ path }: { path: string }) => worker.changedNotes.push(path),
    restartIfSilent: () => {},
    query: async () => [{ path: "Vault/B.md", name: "B", folder: "" }],
  },
}));
vi.mock("../../pages/FileBrowser/contentProviders", () => ({ readExactViewerText: worker.readText }));

const LOCATION = { connectionId: "smb-1", path: "Vault/Projects.base" };
const CELL = { rowId: "Vault/A.md", columnId: "note.status" };
const EDIT = {
  type: "edit-cell",
  requestId: 1,
  ...CELL,
  value: { type: "text", value: "Done" },
  previous: { type: "text", value: "Open" },
} satisfies BaseRequest;
const view = (name: string, settings = "") => `views:\n  - type: table\n    name: ${name}\n${settings}`;
const SAVED_BASE = view("Table");
/** {@link SAVED_BASE} after the user sorted it. */
const SORTED_BASE = view("Table", "    sort:\n      - property: status\n        direction: ASC\n");
const NEW = view("New");
const SORT: BaseEdit = { type: "sort", view: 0, sort: [{ columnId: "note.status", descending: false }] };
const file = (text: string): ExactViewerText => ({ text, displayText: text, revision: "1" });
const NO_CHANGE = { rows: [], groups: null, summaries: {}, orderChanged: false };

let source: NotesBaseSource;
let responses: BaseResponse[];
let saveBase: Mock<SaveBase>;
let writes: { write: PropertyWrite; end: (result: PropertyWriteResult) => void }[];

const nextTasks = () => new Promise((resolve) => setTimeout(resolve));
const listener = () => [...worker.bases.values()].at(-1) as BaseListener;
const openedBases = () => worker.opened as { baseId: number; base: OpenBase }[];
const requestTypes = () => (worker.requests as BaseSessionRequest[]).map(({ type }) => type);
const sendBase = () => listener().onResponse({ type: "base", scope: "Vault", views: [{ id: "Table", name: "Table" }] });
const answerEdit = (requestId = 1) =>
  listener().onResponse({
    type: "cell-changed",
    requestId,
    ...CELL,
    value: EDIT.value,
    ...NO_CHANGE,
    save: { value: "Done", previous: "Open", outdated: false },
  });
const SAVED: PropertyWriteResult = { status: "saved", replaced: "Open", original: null };
const LOCKED: PropertyWriteResult = { status: "failed", problem: { kind: "locked" } };
async function endSave(result: PropertyWriteResult): Promise<void> {
  await nextTasks();
  writes.shift()?.end(result);
  await nextTasks();
}
async function openBase(): Promise<void> {
  source.post({ type: "open" });
  await nextTasks();
  sendBase();
}
/** Tells if the user can leave the table now. */
async function isSettled(): Promise<boolean> {
  let settled = false;
  void source.savesSettled().then(() => {
    settled = true;
  });
  await nextTasks();
  return settled;
}

beforeEach(() => {
  worker.bases.clear();
  worker.opened.length = 0;
  worker.requests.length = 0;
  worker.changedNotes.length = 0;
  worker.readText.mockReset().mockResolvedValue(file(SAVED_BASE));
  responses = [];
  writes = [];
  saveBase = vi.fn<SaveBase>().mockResolvedValue({ status: "saved", revision: "2" });
  source = new NotesBaseSource(
    LOCATION,
    {} as ContentProviderRegistry,
    (write) => new Promise((end) => writes.push({ write, end })),
    saveBase
  );
  source.subscribe((response) => responses.push(response));
});

it("shows the known base immediately after a return from a note, and then looks for changes", async () => {
  await openBase();
  listener().onResponse({ type: "status", status: { complete: true } as never });
  expect(openedBases()).toMatchObject([{ base: { ...LOCATION, text: SAVED_BASE, update: "changed", unsaved: [] } }]);

  // The user or another program can change the base while the table is not visible.
  worker.readText.mockResolvedValue(file(NEW));
  const next: BaseResponse[] = [];
  source.subscribe((response) => next.push(response));
  source.post({ type: "open" });
  expect(next.map(({ type }) => type)).toEqual(["base", "status"]);
  await nextTasks();
  expect(openedBases()).toHaveLength(2);
  expect(openedBases().at(-1)).toMatchObject({ baseId: 1, base: { text: NEW, update: "changed" } });
});

it.each([
  ["only the base", "none", { checkPause: null, problem: null }],
  ["the notes, too, after an error", "changed", { checkPause: null, problem: "connection" }],
])("reads %s after a return if the list of files is slow", async (_case, update, status) => {
  await openBase();
  listener().onResponse({ type: "status", status: status as never });
  source.post({ type: "open" });
  await nextTasks();
  source.post({ type: "refresh" });
  await nextTasks();
  expect(openedBases().map(({ base }) => base.update)).toEqual(["changed", update, "changed"]);
});

it.each(["check", "refresh"] as const)("reads the base again with each %s, because another program can change it", async (type) => {
  await openBase();
  worker.readText.mockResolvedValue(file(NEW));
  source.post({ type });
  await nextTasks();
  source.post({ type: "rebuild" });
  await nextTasks();
  expect(openedBases().map(({ baseId, base }) => [baseId, base.text, base.update])).toEqual([
    [1, SAVED_BASE, "changed"],
    [1, NEW, "changed"],
    [1, NEW, "all"],
  ]);
});

it.each([
  [404, "file_not_found", "missing"],
  [403, "file_access_denied", "access-denied"],
  [503, undefined, "connection"],
])("explains why the base cannot be read (%s)", async (status, code, reason) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  worker.readText.mockRejectedValue({ response: { status, data: { detail: { code } } } });
  source.post({ type: "open" });
  await nextTasks();
  expect(responses).toEqual([{ type: "failed", requestId: null, problem: { kind: "file", reason } }]);
});

it("saves an edit, and then tells the worker to read the note again", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  await nextTasks();
  expect(writes[0]?.write).toMatchObject({ path: "Vault/A.md", name: "status", value: "Done", expected: "Open", replace: false });
  await endSave(SAVED);
  expect(responses.at(-1)).toEqual({ type: "cell-saved", requestIds: [1] });
  expect(worker.requests.at(-1)).toMatchObject({ type: "cell-written", value: "Done", replaced: "Open" });
  expect(worker.changedNotes).toEqual(["Vault/A.md"]);
  expect(source.hasUnsavedCells).toBe(false);
});

it("is settled only after the answer of the worker and after the save", async () => {
  await openBase();
  expect(await isSettled()).toBe(true);
  source.post(EDIT);
  expect(source.hasUnsavedCells).toBe(true);
  expect(await isSettled()).toBe(false);
  answerEdit();
  expect(await isSettled()).toBe(false);
  await endSave(SAVED);
  expect(await isSettled()).toBe(true);
});

it("counts failed saves, and gives them up if the user agrees", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  await endSave(LOCKED);
  expect(responses.at(-1)).toEqual({ type: "cell-save-failed", requestIds: [1], problem: { kind: "locked" } });
  expect(await isSettled()).toBe(true);
  expect(source.failedEdits).toBe(1);

  source.discardFailedEdits();
  expect(source.failedEdits).toBe(0);
  expect(source.hasUnsavedCells).toBe(false);
  expect(requestTypes().at(-1)).toBe("discard-cell");
});

it("does not wait for an edit that the worker refused", async () => {
  await openBase();
  source.post(EDIT);
  listener().onResponse({ type: "cell-save-failed", requestIds: [1], problem: { kind: "missing" } });
  expect(source.hasUnsavedCells).toBe(false);
  expect(await isSettled()).toBe(true);
});

it("shows the value of another program as a value of the table, and reads the note again", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  await endSave({ status: "failed", problem: { kind: "changed", value: "Closed" } });
  expect(responses.at(-1)).toMatchObject({ type: "cell-save-failed", problem: { value: { type: "text", value: "Closed" } } });
  expect(worker.changedNotes).toEqual(["Vault/A.md"]);
  source.post({ type: "retry-cell", ...CELL, replace: true });
  await nextTasks();
  expect(writes.at(-1)?.write).toMatchObject({ value: "Done", replace: true });
});

it("sends an edit again if the worker stopped before its answer", async () => {
  await openBase();
  source.post(EDIT);
  const waiting = isSettled();
  listener().onStopped({ kind: "stopped" });
  expect(responses.at(-1)).toEqual({ type: "failed", requestId: null, problem: { kind: "stopped" } });
  expect(await waiting).toBe(true);
  expect(source.failedEdits).toBe(1);

  await openBase();
  sendBase();
  expect(source.failedEdits).toBe(0);
  expect(requestTypes()).toEqual(["edit-cell", "edit-cell"]);
  answerEdit();
  expect(await isSettled()).toBe(false);
  await endSave(SAVED);
  expect(source.hasUnsavedCells).toBe(false);
});

it("lets the user leave after an error in the worker, and starts again without the old session", async () => {
  await openBase();
  source.post(EDIT);
  const waiting = isSettled();
  listener().onResponse({ type: "failed", requestId: null, problem: { kind: "stopped" } });
  expect(responses.at(-1)).toEqual({ type: "failed", requestId: null, problem: { kind: "stopped" } });
  expect(worker.bases.size).toBe(0);
  expect(await waiting).toBe(true);
  expect(source.failedEdits).toBe(1);

  await openBase();
  expect(openedBases().map(({ baseId }) => baseId)).toEqual([1, 2]);
  expect(requestTypes()).toEqual(["edit-cell", "edit-cell"]);
  listener().onResponse({ type: "failed", requestId: null, problem: { kind: "stopped" } });
  source.discardFailedEdits();
  expect(source.hasUnsavedCells).toBe(false);
});

it("gives a new worker the values that are not saved, and opens the base again for the next query", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  await endSave(LOCKED);
  listener().onStopped({ kind: "slow", expression: "x" });
  source.post({ type: "query", requestId: 2, query: { viewId: "Table", search: "" }, revision: null });
  await nextTasks();
  expect(openedBases().at(-1)?.base.unsaved).toEqual([{ ...CELL, value: "Done" }]);
});

/** What the worker got last: a text with {@link OpenBase} or an unsaved base. */
const lastDraft = () => (worker.requests as BaseSessionRequest[]).findLast((request) => request.type === "show-draft")?.text;
const check = async () => {
  source.post({ type: "check" });
  await nextTasks();
};

it("shows the unsaved base until the user saves it, also if the base opens again", async () => {
  await openBase();
  source.draft.change(SORT);
  expect(lastDraft()).toBe(SORTED_BASE);
  expect(openedBases()).toHaveLength(1);

  await check();
  expect(openedBases().at(-1)?.base).toMatchObject({ text: SORTED_BASE, update: "changed" });
  listener().onStopped({ kind: "stopped" });
  await openBase();
  expect(openedBases().at(-1)?.base.text).toBe(SORTED_BASE);
  expect(saveBase).not.toHaveBeenCalled();

  expect(await source.draft.save()).toBe(true);
  expect(saveBase).toHaveBeenCalledExactlyOnceWith(SORTED_BASE, expect.objectContaining({ text: SAVED_BASE, revision: "1" }));
  worker.readText.mockResolvedValue(file(NEW));
  await check();
  expect(openedBases().at(-1)?.base.text).toBe(NEW);
});

it("keeps the unsaved base if another program changes the file, until the user resets it", async () => {
  await openBase();
  source.draft.change(SORT);
  worker.readText.mockResolvedValue(file(NEW));
  await check();
  expect(openedBases().at(-1)?.base.text).toBe(SORTED_BASE);
  expect(source.draft.getState()).toMatchObject({ changedOutside: true });
  source.draft.reset();
  expect(lastDraft()).toBe(NEW);
  await check();
  expect(openedBases().at(-1)?.base.text).toBe(NEW);
});

it("does not show an older text of the file if the user saved the base while it was read", async () => {
  await openBase();
  let endRead = (_file: ExactViewerText) => {};
  worker.readText.mockReturnValue(new Promise((resolve) => (endRead = resolve)));
  source.post({ type: "check" });
  source.draft.change(SORT);
  await source.draft.save();
  endRead(file(SAVED_BASE));
  await nextTasks();
  expect(openedBases().at(-1)?.base).toMatchObject({ text: SORTED_BASE, update: "changed" });
});

it("saves cells and the base independently of each other", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  source.draft.change(SORT);
  let endSaveOfBase = (_result: BaseSaveResult) => {};
  saveBase.mockReturnValue(new Promise((resolve) => (endSaveOfBase = resolve)));
  const saved = source.draft.save();
  await endSave(LOCKED);
  expect(source.failedEdits).toBe(1);
  expect(source.draft.getState()).toMatchObject({ isSaving: true, changes: { areLarge: false } });
  endSaveOfBase({ status: "failed", problem: { kind: "connection" } });
  expect(await saved).toBe(false);
  expect(source.draft.text).toBe(SORTED_BASE);
  // The next worker gets both.
  await check();
  expect(openedBases().at(-1)?.base).toMatchObject({ text: SORTED_BASE, unsaved: [{ ...CELL, value: "Done" }] });
  source.post({ type: "retry-cell", ...CELL, replace: false });
  await endSave(SAVED);
  expect(source.hasUnsavedCells).toBe(false);
  expect(source.draft.getState().changes).not.toBeNull();
});

it("shows a base that is not UTF-8, but never writes it", async () => {
  worker.readText.mockResolvedValue({ text: null, displayText: SAVED_BASE, revision: "1" });
  await openBase();
  expect(openedBases().at(-1)?.base.text).toBe(SAVED_BASE);
  source.draft.change(SORT);
  expect(source.draft.getState()).toMatchObject({ obstacle: "not-utf8", canSave: false });
  await source.draft.save();
  expect(saveBase).not.toHaveBeenCalled();
});

it("suggests files as links", async () => {
  await openBase();
  expect(await source.suggestFiles("Vault/A.md", "b")).toEqual([{ type: "link", text: "B", target: "Vault/B.md" }]);
});

it("closes the base, but still ends a save that runs", async () => {
  await openBase();
  source.post(EDIT);
  answerEdit();
  await nextTasks();
  source.dispose();
  expect(worker.bases.size).toBe(0);
  const count = responses.length;
  await endSave(SAVED);
  expect(responses).toHaveLength(count);
  expect(worker.changedNotes).toEqual(["Vault/A.md"]);
});
