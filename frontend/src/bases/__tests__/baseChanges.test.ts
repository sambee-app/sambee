import { describe, expect, it } from "vitest";
import { changesOtherViews, compareBases } from "../baseChanges";
import { type BaseEdit, editBase } from "../editBase";
import { parseBase } from "../engine/format/file";

const BASE = `filters: file.ext == "md"
properties:
  note.status:
    displayName: State
views:
  - type: table
    name: All
    order: [file.name, status, budget]
    sort:
      - property: budget
        direction: ASC
  - type: table
    name: Open
    filters: status == "Open"
    order: [file.name, status]
  - type: table
    name: Names
`;

/** Compares the saved base with the one after these changes. */
function changesAfter(...edits: BaseEdit[]) {
  const text = edits.reduce((current, edit) => {
    const next = editBase(current, edit);
    if (next === null) throw new Error("Expected a base that Sambee can change");
    return next;
  }, BASE);
  return compareBases(parseBase(BASE), parseBase(text));
}

const ascending = (columnId: string) => ({ columnId, descending: false });

describe("compareBases", () => {
  it.each<[string, BaseEdit]>([
    ["a sort order", { type: "sort", view: 0, sort: [ascending("note.status")] }],
    ["a group", { type: "group", view: 0, group: ascending("note.status") }],
    ["a hidden column", { type: "hide-column", view: 0, columnId: "note.budget" }],
    ["a new column", { type: "show-column", view: 0, columnId: "note.due" }],
    ["another position of a column", { type: "move-column", view: 0, columnId: "note.budget", before: "note.status" }],
    ["a column width", { type: "resize-column", view: 0, columnId: "note.budget", width: 200 }],
  ])("calls %s a small change", (_name, edit) => {
    expect(changesAfter(edit)).toEqual({ views: new Set(["All"]), hasDeletedViews: false, areLarge: false });
  });

  it.each<[string, BaseEdit, readonly string[]]>([
    ["a summary", { type: "summary", view: 0, columnId: "note.budget", summary: "Sum" }, ["All"]],
    // All views with this column show its name.
    ["a column name", { type: "rename-column", columnId: "note.status", name: "Progress" }, ["All", "Open"]],
    ["a new view", { type: "add-view", name: "New" }, ["New"]],
    ["a copy of a view", { type: "duplicate-view", view: 0, name: "All 2" }, ["All 2"]],
    ["a view name", { type: "rename-view", view: 1, name: "Active" }, ["Active"]],
    ["another position of a view", { type: "move-view", view: 0, to: 1 }, ["Open", "All"]],
  ])("calls %s a large change", (_name, edit, views) => {
    const changes = changesAfter(edit);
    expect(changes?.areLarge).toBe(true);
    expect([...(changes?.views ?? [])]).toEqual(views);
  });

  it("finds a deleted view, and does not mark the views after it", () => {
    expect(changesAfter({ type: "delete-view", view: 0 })).toEqual({ views: new Set(), hasDeletedViews: true, areLarge: true });
  });

  it("finds a large change also among small ones", () => {
    const small: BaseEdit = { type: "sort", view: 1, sort: [ascending("note.status")] };
    expect(changesAfter(small, { type: "summary", view: 0, columnId: "note.budget", summary: "Sum" })).toEqual({
      views: new Set(["All", "Open"]),
      hasDeletedViews: false,
      areLarge: true,
    });
  });

  it("finds no difference after the user changes everything back, and for another layout of the file", () => {
    expect(changesAfter({ type: "sort", view: 0, sort: [] }, { type: "sort", view: 0, sort: [ascending("note.budget")] })).toBeNull();
    expect(compareBases(parseBase(BASE), parseBase(`# Comment\n${BASE}`))).toBeNull();
  });

  it("keeps the changes apart if two views have the same name", () => {
    const twins = BASE.replace("name: Names", "name: All");
    const changed = editBase(twins, { type: "sort", view: 2, sort: [ascending("file.name")] });
    const changes = compareBases(parseBase(twins), parseBase(changed ?? ""));
    expect(changes?.views.size).toBe(1);
    expect(changes?.views).not.toContain("All");
  });

  it("must not lose a base without a saved version, because the file has an error now", () => {
    expect(compareBases(null, parseBase(BASE))).toMatchObject({ areLarge: true, views: new Set(["All", "Open", "Names"]) });
  });
});

it("tells if another view has changes, too", () => {
  const changes = (...views: string[]) => ({ views: new Set(views), hasDeletedViews: false, areLarge: false });
  expect(changesOtherViews(changes("All"), "All")).toBe(false);
  expect(changesOtherViews(changes("All", "Open"), "All")).toBe(true);
  expect(changesOtherViews(changes("All"), "Open")).toBe(true);
  // No view in the list shows a deleted one.
  expect(changesOtherViews({ ...changes("All"), hasDeletedViews: true }, "All")).toBe(true);
});
