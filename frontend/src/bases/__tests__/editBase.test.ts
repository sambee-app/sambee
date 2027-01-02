import { describe, expect, it } from "vitest";
import { type BaseEdit, editBase, findViewIndex, unusedViewName } from "../editBase";
import fixture from "../engine/__tests__/fixtures/format.json";
import { parseBase } from "../engine/format/file";

/** A base as a user writes it, with comments, settings of a plugin, nested groups, and different quotes. */
const BASE = `# All recipes
filters:
  and:
    - file.inFolder("Recipes") # only this folder
    - or:
        - 'status != "done"'
        - not:
            - file.hasTag("old")

formulas:
  total: 'prep + cook'   # minutes
  "per person": "(total / servings).round(1)"
plugin-x: { mode: fast, list: [1, 2] }
properties:
  # Shorter name
  note.prep:
    displayName: "Preparation"
    plugin-width: 3
views:
  # The first view
  - type: table
    name: All
    order:
      - file.name
      # Time
      - prep # minutes
      - note.cook
      - formula.total
    sort:
      - property: prep
        direction: ASC
    columnSize:
      note.prep: 120
    plugin-y: 'keep me'
  # Cards for the phone
  - type: cards
    name: "Cards"
    image: note.cover
    groupBy:
      property: status
      direction: ASC
    groupOrder: [open, done]
    filters: 'servings > 2'
# The end
`;

/** The result must be the complete file with only the lines of the change. */
function expectChange(source: string, edit: BaseEdit, from: string, to: string) {
  expect(source.split(from)).toHaveLength(2);
  expect(editBase(source, edit)).toBe(source.replace(from, () => to));
}

describe("editBase", () => {
  const change = (edit: BaseEdit, from: string, to: string) => expectChange(BASE, edit, from, to);

  describe("columns", () => {
    it("shows a column after the last one", () => {
      change(
        { type: "show-column", view: 0, columnId: "note.servings" },
        "      - formula.total\n",
        "      - formula.total\n      - servings\n"
      );
    });

    it("writes the name column if the view has no columns yet", () => {
      change(
        { type: "show-column", view: 1, columnId: "file.size" },
        "    filters: 'servings > 2'\n",
        "    filters: 'servings > 2'\n    order:\n      - file.name\n      - file.size\n"
      );
    });

    it("hides a column with its comments, and keeps its width and its name", () => {
      change({ type: "hide-column", view: 0, columnId: "note.prep" }, "      # Time\n      - prep # minutes\n", "");
    });

    it("hides a column that is in the list two times", () => {
      const source = "views:\n  - type: table\n    name: T\n    order: [note.a, b, a]\n";
      expectChange(source, { type: "hide-column", view: 0, columnId: "note.a" }, "[note.a, b, a]", "[b]");
    });

    it.each([
      [
        "before another column",
        "file.name",
        "      # Time\n      - prep # minutes\n      - file.name\n      - note.cook\n      - formula.total\n",
      ],
      ["to the end", null, "      - file.name\n      - note.cook\n      - formula.total\n      # Time\n      - prep # minutes\n"],
    ])("moves a column with its comments %s", (_name, before, expected) => {
      change(
        { type: "move-column", view: 0, columnId: "note.prep", before },
        "      - file.name\n      # Time\n      - prep # minutes\n      - note.cook\n      - formula.total\n",
        expected
      );
    });

    it("changes the width of a column", () => {
      change({ type: "resize-column", view: 0, columnId: "note.prep", width: 99.6 }, "note.prep: 120", "note.prep: 100");
      change(
        { type: "resize-column", view: 0, columnId: "file.name", width: 300 },
        "note.prep: 120\n",
        "note.prep: 120\n      file.name: 300\n"
      );
    });

    it("changes only the name for the display", () => {
      change(
        { type: "rename-column", columnId: "note.prep", name: "Prep: time" },
        'displayName: "Preparation"',
        'displayName: "Prep: time"'
      );
      change(
        { type: "rename-column", columnId: "formula.total", name: "Total" },
        "    plugin-width: 3\n",
        "    plugin-width: 3\n  formula.total:\n    displayName: Total\n"
      );
    });

    it("restores the original name, and keeps the other settings of the property", () => {
      change({ type: "rename-column", columnId: "note.prep", name: "" }, '    displayName: "Preparation"\n', "");
      const source = "properties:\n  prep:\n    displayName: Preparation\nviews: []\n";
      expect(editBase(source, { type: "rename-column", columnId: "note.prep", name: "" })).toBe("views: []\n");
    });
  });

  describe("sort and group", () => {
    it("adds, changes, and removes a sort property", () => {
      const sort = "      - property: prep\n        direction: ASC\n";
      const prep = { columnId: "note.prep", descending: false };
      const total = { columnId: "formula.total", descending: true };
      change({ type: "sort", view: 0, sort: [total, prep] }, sort, `      - property: formula.total\n        direction: DESC\n${sort}`);
      change({ type: "sort", view: 0, sort: [{ ...prep, descending: true }] }, sort, sort.replace("ASC", "DESC"));
      change({ type: "sort", view: 0, sort: [] }, `    sort:\n${sort}`, "");
    });

    it("keeps the spelling of a property in the file", () => {
      const source =
        "views:\n  - type: table\n    name: T\n    order: [Status]\n    sort:\n      - property: status\n        direction: ASC\n";
      const edit: BaseEdit = { type: "sort", view: 0, sort: [{ columnId: "note.Status", descending: true }] };
      expect(editBase(source, edit)).toBe(source.replace("ASC", "DESC"));
    });

    it("groups by a property", () => {
      change(
        { type: "group", view: 0, group: { columnId: "note.status", descending: false } },
        "    name: All\n",
        "    name: All\n    groupBy:\n      property: status\n      direction: ASC\n"
      );
    });

    it("removes the fixed order of the groups if the user changes the group", () => {
      const group = "    groupBy:\n      property: status\n      direction: ASC\n    groupOrder: [open, done]\n";
      change(
        { type: "group", view: 1, group: { columnId: "note.status", descending: true } },
        group,
        "    groupBy:\n      property: status\n      direction: DESC\n"
      );
      change({ type: "group", view: 1, group: null }, group, "");
      expect(editBase(BASE, { type: "group", view: 1, group: { columnId: "note.status", descending: false } })).toBe(BASE);
    });
  });

  it("adds, changes, and removes a summary", () => {
    const added = editBase(BASE, { type: "summary", view: 0, columnId: "note.prep", summary: "Average" }) ?? "";
    expect(added).toBe(BASE.replace("    columnSize:", "    summaries:\n      prep: Average\n    columnSize:"));
    expectChange(added, { type: "summary", view: 0, columnId: "note.prep", summary: "my own" }, "prep: Average", "prep: my own");
    expect(editBase(added, { type: "summary", view: 0, columnId: "note.prep", summary: null })).toBe(BASE);
  });

  it("changes the valid one of two entries for the same property", () => {
    const source = "views:\n  - type: table\n    name: T\n    summaries: {note.a: Sum, a: Max}\n    limit: 5\n";
    expectChange(source, { type: "summary", view: 0, columnId: "note.a", summary: "Min" }, "a: Max", "a: Min");
    expectChange(source, { type: "summary", view: 0, columnId: "note.a", summary: null }, "    summaries: {note.a: Sum, a: Max}\n", "");
  });

  describe("views", () => {
    const first = BASE.slice(BASE.indexOf("  # The first view"), BASE.indexOf("  # Cards for"));
    const second = BASE.slice(BASE.indexOf("  # Cards for"), BASE.indexOf("# The end"));

    it("adds a view", () => {
      change({ type: "add-view", name: "View" }, "'servings > 2'\n", "'servings > 2'\n  - type: table\n    name: View\n");
    });

    it("renames a view", () => {
      change({ type: "rename-view", view: 0, name: "123" }, "name: All", 'name: "123"');
    });

    it("changes the order of the views", () => {
      change({ type: "move-view", view: 0, to: 1 }, first + second, second + first);
      change({ type: "move-view", view: 1, to: 0 }, first + second, second + first);
    });

    it("deletes a view, but not the last one", () => {
      // The comment above the first view can also describe the list.
      change({ type: "delete-view", view: 0 }, first + second, `  # The first view\n${second}`);
      change({ type: "delete-view", view: 1 }, second, "");
      expect(() => editBase("views: [{type: table, name: T}]", { type: "delete-view", view: 0 })).toThrow("last view");
    });

    it("duplicates a view with its unknown settings", () => {
      const result = editBase(BASE, { type: "duplicate-view", view: 0, name: "All 2" }) ?? "";
      const start = BASE.indexOf("  # Cards for");
      expect(result.startsWith(BASE.slice(0, start))).toBe(true);
      expect(result.endsWith(BASE.slice(start))).toBe(true);
      const { views = [] } = parseBase(result);
      expect(views[1]).toEqual({ ...views[0], name: "All 2" });
    });
  });

  it.each([
    ["an empty file", "", "views:\n  - type: table\n    name: View\n    order:\n      - file.name\n      - a\n"],
    [
      "a file with only a comment",
      "# Empty",
      "# Empty\nviews:\n  - type: table\n    name: View\n    order:\n      - file.name\n      - a\n",
    ],
    ["an empty list", "views: []\nx: 1\n", "views:\n  - type: table\n    name: View\n    order:\n      - file.name\n      - a\nx: 1\n"],
    [
      "a name without a list",
      "views: # none\nx: 1\n",
      "views: # none\n  - type: table\n    name: View\n    order:\n      - file.name\n      - a\nx: 1\n",
    ],
  ])("writes the default view for %s", (_name, source, expected) => {
    expect(editBase(source, { type: "show-column", view: 0, columnId: "note.a" })).toBe(expected);
  });

  it.each([
    [
      "Windows line breaks",
      "views:\r\n  - type: table\r\n    name: T",
      "views:\r\n  - type: table\r\n    name: T\r\n    order:\r\n      - file.name\r\n      - a",
    ],
    [
      "a byte order mark",
      "\uFEFFviews:\n  - type: table\n    name: T\n",
      "\uFEFFviews:\n  - type: table\n    name: T\n    order:\n      - file.name\n      - a\n",
    ],
    [
      "lists without an indent",
      "views:\n- type: table\n  name: T\n  order:\n  - file.name\n",
      "views:\n- type: table\n  name: T\n  order:\n  - file.name\n  - a\n",
    ],
    ["maps on one line", 'views: [{type: table, name: "T"}]', 'views: [{ type: table, name: "T", order: [file.name, a] }]'],
  ])("keeps %s", (_name, source, expected) => {
    expect(editBase(source, { type: "show-column", view: 0, columnId: "note.a" })).toBe(expected);
  });

  it("keeps a byte order mark before a new or a removed first setting", () => {
    const rename = (name: string): BaseEdit => ({ type: "rename-column", columnId: "note.a", name });
    const views = "views:\n  - type: table\n    name: T\n";
    const renamed = `properties:\n  note.a:\n    displayName: A\n${views}`;
    expect(editBase(`\uFEFF${views}`, rename("A"))).toBe(`\uFEFF${renamed}`);
    expect(editBase(`\uFEFF${renamed}`, rename(""))).toBe(`\uFEFF${views}`);
    expect(editBase("\uFEFF", { type: "add-view", name: "A" })).toMatch(/^\uFEFFviews:\n/);
  });

  it.each<[string, string, BaseEdit, string | null]>([
    [
      "a list with a # in a text",
      'views:\n  - type: table\n    name: T\n    order: [file.name, "my #tag"]\n',
      { type: "show-column", view: 0, columnId: "note.b" },
      'views:\n  - type: table\n    name: T\n    order: [file.name, "my #tag", b]\n',
    ],
    [
      "maps with a # in a name",
      "views: [{ type: table, name: 'Recipe #1' }]\n",
      { type: "show-column", view: 0, columnId: "note.b" },
      "views: [{ type: table, name: 'Recipe #1', order: [file.name, b] }]\n",
    ],
    [
      "a list with a comment",
      "views:\n  - type: table\n    name: T\n    order: [file.name, # The name\n      a]\n",
      { type: "show-column", view: 0, columnId: "note.b" },
      null,
    ],
    [
      "maps with a comment",
      "views: [{ type: table, name: A }, # The first one\n  { type: table, name: B }]\n",
      { type: "add-view", name: "C" },
      null,
    ],
  ])("changes brackets only if no comment gets lost: %s", (_name, source, edit, expected) => {
    expect(editBase(source, edit)).toBe(expected);
  });

  it("refuses a change that would also change another part of the file", () => {
    const source =
      "views:\n  - type: table\n    name: A\n    order: &columns [file.name, a]\n  - type: table\n    name: B\n    order: *columns\n";
    expect(editBase(source, { type: "show-column", view: 0, columnId: "note.b" })).toBeNull();
    expect(editBase(source, { type: "show-column", view: 1, columnId: "note.b" })).toBe(
      source.replace("order: *columns\n", "order:\n      - file.name\n      - a\n      - b\n")
    );
  });

  it("refuses to change a file that is not a valid base", () => {
    expect(editBase("views: [", { type: "add-view", name: "A" })).toBeNull();
  });

  const edits: readonly BaseEdit[] = [
    { type: "show-column", view: 0, columnId: "note.new" },
    { type: "hide-column", view: 0, columnId: "note.n" },
    { type: "move-column", view: 0, columnId: "note.n", before: "file.name" },
    { type: "resize-column", view: 0, columnId: "note.n", width: 77 },
    { type: "sort", view: 0, sort: [{ columnId: "note.q", descending: true }] },
    { type: "group", view: 0, group: { columnId: "note.q", descending: true } },
    { type: "summary", view: 0, columnId: "note.n", summary: "Max" },
    { type: "rename-view", view: 0, name: "New: name" },
    { type: "duplicate-view", view: 0, name: "Copy" },
    { type: "add-view", name: "Added" },
    { type: "rename-column", columnId: "note.n", name: "Nice" },
  ];
  it.each(edits)("keeps the rest of every layout after $type", (edit) => {
    for (const { name, input } of fixture.normalize) {
      const result = editBase(input, edit);
      expect(result, name).not.toBeNull();
      const before = parseBase(input);
      const after = parseBase(result ?? "");
      const isSame = edit.type === "rename-column" ? "views" : "properties";
      expect(after[isSame], name).toEqual(before[isSame]);
      expect({ ...after, views: null, properties: null }, name).toEqual({ ...before, views: null, properties: null });
      // The original lines stay, except the lines with the change.
      const lines = new Set(result?.split("\n"));
      const lost = input.split("\n").filter((line) => !lines.has(line));
      expect(lost.length, `${name}: ${lost.join("\n")}`).toBeLessThanOrEqual(6);
    }
  });
});

describe("the names of views", () => {
  const base = parseBase("views: [{type: table, name: A}, {type: table, name: A}, {type: table, name: A 2}]");

  it("finds a name that is not in use", () => {
    expect(unusedViewName(base, "A")).toBe("A 3");
    expect(unusedViewName(base, "B")).toBe("B");
  });

  it("finds a view by its identifier, also if two views have the same name", () => {
    expect(findViewIndex(base, "A\n2")).toBe(1);
    expect(findViewIndex(base, "gone")).toBe(-1);
  });
});
