import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { BaseDraft } from "../baseDraft";
import type { BaseFileText, BaseSaveResult, SaveBase } from "../baseFile";
import type { BaseEdit } from "../editBase";

const SAVED = `# The team uses this base
views:
  - type: table
    name: All
    order: [file.name, status]
`;
const SORT: BaseEdit = { type: "sort", view: 0, sort: [{ columnId: "note.status", descending: false }] };
const NO_SORT: BaseEdit = { type: "sort", view: 0, sort: [] };
const SORTED = `${SAVED}    sort:\n      - property: status\n        direction: ASC\n`;
/** A large change. */
const RENAME: BaseEdit = { type: "rename-view", view: 0, name: "Mine" };
const RENAMED = SAVED.replace("name: All", "name: Mine");
const THEIRS = SAVED.replace("[file.name, status]", "[file.name]");
const HIDE: BaseEdit = { type: "hide-column", view: 0, columnId: "note.status" };
/** Both views use the same list, so a change of the first one would also change the second one. */
const SHARED = `views:
  - type: table
    name: All
    order: &columns [file.name, status]
  - type: table
    name: Same
    order: *columns
`;
const UNCHANGED = { changes: null, obstacle: null, canSave: false, problem: null, hasConflict: false, changedOutside: false };

const file = (text: string, change: Partial<BaseFileText> = {}): BaseFileText => ({ text, revision: "1", isUtf8: true, ...change });

let save: Mock<SaveBase>;
let show: Mock<(text: string) => void>;
let draft: BaseDraft;

/** Sambee read the file again. */
const read = (text: string, change?: Partial<BaseFileText>) => draft.fileRead(file(text, change), draft.file);
/** A save that ends when the test says so. */
function slowSave() {
  let end = (_result: BaseSaveResult) => {};
  save.mockReturnValueOnce(new Promise((resolve) => (end = resolve)));
  return (result: BaseSaveResult) => end(result);
}
/** The user leaves the base. */
function leave() {
  const step = { proceed: vi.fn(), reset: vi.fn() };
  return { ...step, asked: draft.ask(step) };
}

beforeEach(() => {
  save = vi.fn<SaveBase>().mockResolvedValue({ status: "saved", revision: "2" });
  show = vi.fn();
  draft = new BaseDraft({ save, show });
  read(SAVED);
});

describe("changes", () => {
  it("change only the table until the user saves them", async () => {
    expect(draft.change(SORT)?.views?.[0]?.sort).toHaveLength(1);
    expect(draft.text).toBe(SORTED);
    expect(show).toHaveBeenLastCalledWith(SORTED);
    expect(draft.getState()).toMatchObject({ canSave: true, changes: { areLarge: false } });
    expect(save).not.toHaveBeenCalled();

    const listener = vi.fn();
    draft.subscribe(listener);
    expect(await draft.save()).toBe(true);
    expect(save).toHaveBeenCalledExactlyOnceWith(SORTED, file(SAVED));
    expect(listener).toHaveBeenCalled();
    expect(draft.getState()).toMatchObject(UNCHANGED);
    expect(draft.file).toEqual(file(SORTED, { revision: "2" }));
    // The table already shows this text.
    expect(show).toHaveBeenCalledOnce();
  });

  it("are gone if the user changes everything back, or resets the view", () => {
    draft.change(SORT);
    draft.change(NO_SORT);
    expect(draft.getState()).toMatchObject({ ...UNCHANGED, resets: 0 });
    expect(draft.text).toBe(SAVED);
    draft.change(RENAME);
    draft.reset();
    expect(draft.getState()).toMatchObject({ ...UNCHANGED, resets: 1, base: { views: [{ name: "All" }] } });
    expect(show).toHaveBeenLastCalledWith(SAVED);
    draft.reset();
    expect(draft.getState().resets).toBe(1);
  });

  it("are not possible before the file is known, for a file with an error, and while a save runs", async () => {
    const unread = new BaseDraft({ save, show });
    expect(unread.change(SORT)).toBeNull();
    read("views: [");
    expect(draft.getState().base).toBeNull();
    expect(draft.change(SORT)).toBeNull();
    read(SAVED);
    draft.change(SORT);
    const endSave = slowSave();
    const saved = draft.save();
    expect(draft.getState().isSaving).toBe(true);
    expect(draft.change(RENAME)).toBeNull();
    draft.reset();
    expect(draft.text).toBe(SORTED);
    endSave({ status: "saved", revision: "2" });
    await saved;
    expect(draft.change(RENAME)).not.toBeNull();
  });
});

describe("save", () => {
  it("writes nothing without a change, and only one time for two requests", async () => {
    expect(await draft.save()).toBe(true);
    expect(save).not.toHaveBeenCalled();
    draft.change(SORT);
    await Promise.all([draft.save(), draft.save()]);
    expect(save).toHaveBeenCalledOnce();
  });

  it("keeps the changes after a problem, and makes a new problem for each attempt", async () => {
    save.mockImplementation(async () => ({ status: "failed", problem: { kind: "locked" } }));
    draft.change(SORT);
    expect(await draft.save()).toBe(false);
    const { problem } = draft.getState();
    expect(problem).toEqual({ kind: "locked" });
    expect(draft.getState()).toMatchObject({ canSave: true, isSaving: false });
    await draft.save();
    expect(draft.getState().problem).not.toBe(problem);
    expect(draft.text).toBe(SORTED);
    draft.change(RENAME);
    expect(draft.getState().problem).toBeNull();
  });

  it.each([
    ["has an unusual layout", SHARED, true, "layout"],
    ["is not UTF-8", SAVED, false, "not-utf8"],
  ])("is not possible if the file %s, but the table shows the change", async (_name, text, isUtf8, obstacle) => {
    read(text, { isUtf8 });
    expect(draft.change(HIDE)?.views?.[0]?.order).toEqual(["file.name"]);
    expect(draft.getState()).toMatchObject({ obstacle, canSave: false });
    draft.change(RENAME);
    expect(await draft.save()).toBe(false);
    expect(save).not.toHaveBeenCalled();
    // The question would not help, because the user cannot save.
    expect(draft.mustAsk).toBe(false);
    expect(draft.getState().obstacle).toBe(obstacle);
    expect(draft.getState().base?.views?.[0]).toMatchObject({ name: "Mine", order: ["file.name"] });
    draft.reset();
    expect(draft.getState()).toMatchObject(UNCHANGED);
    expect(draft.text).toBe(text);
  });

  it("shows the original file after the user takes back a change that they cannot save", () => {
    read(SHARED);
    draft.change(HIDE);
    expect(draft.getState().obstacle).toBe("layout");
    draft.change({ ...HIDE, type: "show-column" });
    expect(draft.getState()).toMatchObject(UNCHANGED);
    expect(draft.text).toBe(SHARED);
  });

  it("includes the deletion of a view, also if the user adds another one", () => {
    draft.change({ type: "add-view", name: "New" });
    draft.change({ type: "delete-view", view: 0 });
    expect(draft.getState().changes).toMatchObject({ views: new Set(["New"]), hasDeletedViews: true });
    draft.change({ type: "rename-view", view: 0, name: "All" });
    expect(draft.getState().changes).toMatchObject({ views: new Set(["All"]), hasDeletedViews: true });
    draft.reset();
    draft.change({ type: "add-view", name: "New" });
    draft.change({ type: "delete-view", view: 1 });
    draft.change(RENAME);
    expect(draft.getState().changes).toMatchObject({ views: new Set(["Mine"]), hasDeletedViews: false });
  });

  it("is not possible without write access, and nothing asks about it", async () => {
    draft.setReadOnly(true);
    draft.change(RENAME);
    expect(draft.getState()).toMatchObject({ canSave: false, changes: { areLarge: true } });
    await draft.save();
    expect(save).not.toHaveBeenCalled();
    const { proceed } = leave();
    expect(proceed).toHaveBeenCalledOnce();
    draft.setReadOnly(false);
    expect(draft.getState().canSave).toBe(true);
  });
});

describe("another program", () => {
  it("changes the table if the user has no changes", () => {
    read(THEIRS);
    expect(draft.text).toBe(THEIRS);
    expect(draft.getState()).toMatchObject({ ...UNCHANGED, base: { views: [{ order: ["file.name"] }] } });
  });

  it("does not change the table while the user has changes, until they reset the view", () => {
    draft.change(SORT);
    read(THEIRS);
    expect(draft.text).toBe(SORTED);
    expect(draft.getState()).toMatchObject({ changedOutside: true, hasConflict: false });
    draft.reset();
    expect(draft.text).toBe(THEIRS);
    expect(draft.getState()).toMatchObject(UNCHANGED);
  });

  it("does not disturb the user if it restores the file, touches only its time, or writes the same changes", () => {
    draft.change(SORT);
    read(THEIRS);
    read(SAVED, { revision: "3" });
    expect(draft.getState()).toMatchObject({ changedOutside: false, canSave: true });
    expect(draft.file?.revision).toBe("3");
    read(SORTED, { revision: "4" });
    expect(draft.getState()).toMatchObject(UNCHANGED);
    expect(draft.getState().resets).toBe(0);
  });

  it("gets its changes into the table as soon as the user has no changes anymore", () => {
    draft.change(SORT);
    read(THEIRS);
    draft.change(NO_SORT);
    expect(draft.text).toBe(THEIRS);
    expect(draft.getState()).toMatchObject(UNCHANGED);
  });

  it("does not win with a text that is older than the save of the user", async () => {
    const known = draft.file;
    draft.change(SORT);
    await draft.save();
    draft.fileRead(file(SAVED), known);
    expect(draft.text).toBe(SORTED);
  });

  describe("and a save", () => {
    beforeEach(async () => {
      draft.change(SORT);
      save.mockResolvedValueOnce({ status: "changed", current: file(THEIRS, { revision: "5" }) });
      expect(await draft.save()).toBe(false);
      expect(draft.getState()).toMatchObject({ hasConflict: true, problem: null });
    });

    it("can use the version of the program", () => {
      draft.acceptSavedFile();
      expect(draft.text).toBe(THEIRS);
      expect(draft.getState()).toMatchObject({ ...UNCHANGED, resets: 1 });
    });

    it("can use the version of the user for the next save", async () => {
      draft.keepDraft();
      expect(draft.getState()).toMatchObject({ hasConflict: false, changedOutside: false, canSave: true });
      expect(await draft.save()).toBe(true);
      expect(save).toHaveBeenLastCalledWith(SORTED, file(THEIRS, { revision: "5" }));
      expect(draft.getState()).toMatchObject(UNCHANGED);
    });
  });

  it("makes the changes of the user large if it writes a file with an error", async () => {
    draft.change(SORT);
    save.mockResolvedValueOnce({ status: "changed", current: file("views: [") });
    await draft.save();
    draft.keepDraft();
    expect(draft.mustAsk).toBe(true);
  });
});

describe("question before a loss of changes", () => {
  it("does not appear for small changes", () => {
    draft.change(SORT);
    const { proceed } = leave();
    expect(proceed).toHaveBeenCalledOnce();
    expect(draft.getState().isAsking).toBe(false);
  });

  it("lets the user stay, discard, or save", async () => {
    draft.change(RENAME);
    expect(draft.mustAsk).toBe(true);
    const first = leave();
    expect(draft.getState().isAsking).toBe(true);
    draft.cancel();
    expect(first.reset).toHaveBeenCalledOnce();
    expect(draft.getState()).toMatchObject({ isAsking: false, canSave: true });

    const second = leave();
    await draft.saveAndProceed();
    expect(save).toHaveBeenCalledExactlyOnceWith(RENAMED, file(SAVED));
    expect(second.proceed).toHaveBeenCalledOnce();

    draft.change(SORT);
    draft.change({ ...RENAME, name: "Other" });
    const third = leave();
    const { text } = draft;
    draft.discard();
    expect(third.proceed).toHaveBeenCalledOnce();
    // Another question can follow, and the user can still stay there. So only the step itself ends the changes.
    expect(draft.text).toBe(text);
    expect(first.proceed).not.toHaveBeenCalled();
  });

  it("stays open if the save fails, or if the user must choose a version first", async () => {
    draft.change(RENAME);
    const { proceed, reset } = leave();
    save.mockResolvedValueOnce({ status: "failed", problem: { kind: "connection" } });
    await draft.saveAndProceed();
    expect(draft.getState()).toMatchObject({ isAsking: true, problem: { kind: "connection" } });

    save.mockResolvedValueOnce({ status: "changed", current: file(THEIRS) });
    await draft.saveAndProceed();
    expect(draft.getState()).toMatchObject({ isAsking: true, hasConflict: true });
    // The user did not see the other version yet, so they stay.
    draft.acceptSavedFile();
    expect(reset).toHaveBeenCalledOnce();
    expect(proceed).not.toHaveBeenCalled();
    expect(draft.getState()).toMatchObject({ isAsking: false, hasConflict: false });
  });

  it("waits for a running save, and answers only the last step", async () => {
    draft.change(SORT);
    const endSave = slowSave();
    void draft.save();
    expect(draft.mustAsk).toBe(true);
    const first = leave();
    const second = leave();
    expect(second.proceed).not.toHaveBeenCalled();
    endSave({ status: "saved", revision: "2" });
    await second.asked;
    expect(first.proceed).not.toHaveBeenCalled();
    expect(second.proceed).toHaveBeenCalledOnce();
  });

  it("appears also for small changes if the running save fails", async () => {
    draft.change(SORT);
    save.mockResolvedValueOnce({ status: "failed", problem: { kind: "locked" } });
    void draft.save();
    const { asked, proceed } = leave();
    await asked;
    expect(draft.getState().isAsking).toBe(true);
    draft.discard();
    expect(proceed).toHaveBeenCalledOnce();
  });

  it("appears before a reset ends large changes", () => {
    draft.change(SORT);
    draft.requestReset();
    expect(draft.text).toBe(SAVED);
    draft.change(RENAME);
    draft.requestReset();
    expect(draft.text).toBe(RENAMED);
    draft.cancel();
    expect(draft.text).toBe(RENAMED);
    draft.requestReset();
    draft.discard();
    expect(draft.text).toBe(SAVED);
    expect(draft.getState()).toMatchObject(UNCHANGED);
  });

  it.each<[string, BaseSaveResult]>([
    ["failed", { status: "failed", problem: { kind: "connection" } }],
    ["found another version", { status: "changed", current: file(THEIRS) }],
  ])("appears also for small changes that the user saved, if the save ended earlier and %s", async (_name, result) => {
    draft.change(SORT);
    save.mockResolvedValueOnce(result);
    await draft.save();
    expect(draft.mustAsk).toBe(true);
    // Neither the decision for their own version nor one more change brings their changes into the file.
    draft.keepDraft();
    draft.change(HIDE);
    expect(draft.getState()).toMatchObject({ changes: { areLarge: false }, problem: null, hasConflict: false });
    const { proceed } = leave();
    expect(proceed).not.toHaveBeenCalled();
    await draft.saveAndProceed();
    expect(proceed).toHaveBeenCalledOnce();

    draft.change(SORT);
    draft.change(NO_SORT);
    draft.change(SORT);
    expect(draft.mustAsk).toBe(false);
  });

  describe("ends if there is nothing to save anymore", () => {
    /** Another program wrote the same change, and a comment. */
    const SAME = `# Another comment\n${RENAMED}`;

    it("because the version of another program contains the same changes", async () => {
      draft.change(RENAME);
      const { proceed, reset } = leave();
      save.mockResolvedValueOnce({ status: "changed", current: file(SAME) });
      await draft.saveAndProceed();
      expect(draft.getState()).toMatchObject({ isAsking: true, hasConflict: true });
      draft.keepDraft();
      expect(draft.getState()).toMatchObject({ ...UNCHANGED, isAsking: false });
      expect(draft.text).toBe(SAME);
      expect(proceed).toHaveBeenCalledOnce();
      expect(reset).not.toHaveBeenCalled();
      expect(save).toHaveBeenCalledOnce();
    });

    it("because the file has the text of the user now", () => {
      draft.change(RENAME);
      const { proceed } = leave();
      read(THEIRS);
      expect(draft.getState().isAsking).toBe(true);
      read(RENAMED);
      expect(draft.getState()).toMatchObject({ ...UNCHANGED, isAsking: false });
      expect(proceed).toHaveBeenCalledOnce();
    });
  });
});
