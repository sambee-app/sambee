import { describe, expect, it } from "vitest";
import { type BaseFile, type BaseHost, type EvaluationContext, RowScope } from "../expr/evaluate";
import { parseBase } from "../format/file";
import type { Base, BaseView } from "../query/base";
import { checkView } from "../query/check";
import { arrangeRows, filterRows, summarize } from "../query/query";
import { formulaErrorText } from "../values/errors";
import { createCollate, toText } from "../values/value";
import { allTags } from "./capturedTags";
import probes from "./fixtures/query.json";

interface SnapshotFile {
  ctime: number;
  mtime: number;
  size: number;
  frontmatter: Record<string, unknown> | null;
  tags: string[];
}

/** A host over captured files without links (these bases don't use any). */
function hostOf(files: Record<string, SnapshotFile>): BaseHost {
  const paths = Object.keys(files);
  return {
    file: (path): BaseFile | null => (files[path] ? { path, ...files[path], tags: allTags(files[path]) } : null),
    resolve: (link) => [link, `${link}.md`].find((p) => files[p]) ?? paths.find((p) => p.endsWith(`/${link}.md`)) ?? null,
  };
}

const viewNamed = (base: Base, name: string): BaseView => {
  const view = base.views?.find((candidate) => candidate.name === name);
  if (!view) throw new Error(`View "${name}" not found`);
  return view;
};

function run(base: Base, name: string, files: Record<string, SnapshotFile>, thisPath: string) {
  const view = viewNamed(base, name);
  const context: EvaluationContext = {
    host: hostOf(files),
    now: Date.now(),
    thisPath,
    formulas: base.formulas ?? {},
    collate: createCollate("en"),
  };
  const expressions: string[] = [];
  const onExpression = (expression: string) => expressions.push(expression);
  const all = Object.keys(files).map((path) => new RowScope(context, path));
  const { rows, errors } = filterRows(all, [base.filters, view.filters], onExpression);
  return { ...arrangeRows(rows, view, context.collate, onExpression), total: rows.length, errors, expressions, context };
}

const names = (paths: readonly { path: string }[]) => paths.map(({ path }) => path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/, ""));
const groupsOf = ({ groups }: ReturnType<typeof run>) => groups?.map((g) => ({ key: g.key && toText(g.key), rows: names(g.rows) }));

describe("queries match Obsidian on probe notes", () => {
  const files = probes.files as unknown as Record<string, SnapshotFile>;
  const base = (name: keyof typeof probes.bases) => parseBase(probes.bases[name]);
  const capturedNames = (rows: readonly string[]) => names(rows.map((path) => ({ path })));

  // Where Obsidian's own behaviour isn't followed (each a quirk, not a rule).
  const DIVERGES = new Set([
    // A column mixing numbers, text, dates, lists and a checkbox: Obsidian's order follows from comparisons that
    // contradict each other; this engine's order is consistent instead.
    "sort mixed ASC",
    "sort mixed DESC",
    // Obsidian only computes formulas shown in `order`, so sorting or grouping by any other formula does nothing.
    "sort formula.len ASC",
    "sort formula.err ASC",
    "group formula.len DESC",
  ]);

  it.each(probes.sortGroup.filter(({ view }) => !DIVERGES.has(view)).map((view) => [view.view, view] as const))(
    "sort/group: %s",
    (name, view) => {
      const result = run(base("sortGroup"), name, files, probes.base);
      if (view.groups.length <= 1) return expect(names(result.rows)).toEqual(capturedNames(view.rows));
      const groups = view.groups as { key: { type: string; string: string } | null; rows: string[] }[];
      // Obsidian's groups: the group without a value has a Null key.
      expect(groupsOf(result)).toEqual(
        groups.map((g) => ({ key: !g.key || g.key.type === "Null" ? null : g.key.string, rows: capturedNames(g.rows) }))
      );
    }
  );

  it.each(probes.filters.map((view) => [view.view, view] as const))("filter: %s", (name, view) => {
    expect(names(run(base("filters"), name, files, probes.base).rows)).toEqual(capturedNames(view.rows));
  });

  it("leaves out and reports the rows a filter errors on; a null value doesn't error", () => {
    const result = run(base("filters"), "error all", files, probes.base);
    expect(result.rows).toEqual([]);
    // E and H have no `n`: `null.nope()` is null, not an error.
    expect(names(result.errors).sort()).toEqual(["0", "A", "B", "C", "D", "F", "G", "I"]);
    expect(new Set(result.errors.map(({ error }) => formulaErrorText(error)))).toEqual(
      new Set(['Cannot find function "nope" on type Number'])
    );
  });

  describe("summaries", () => {
    const summaries = base("summaries");
    const { rows, context } = run(summaries, "T", files, probes.base);
    const subsets = { all: rows, ABC: rows.filter((r) => /\/[ABC]\.md$/.test(r.path)), none: [] };
    // Obsidian counts empty values and texts as 0 in the average, but not in the median or the standard deviation. The
    // average can then be lower than the lowest value. This engine uses only the numbers.
    const DIVERGES = new Map([
      ["all note.n Average", "15.44"],
      ["all note.mixed Average", "5"],
      ["all formula.half Average", "7.72"],
      ["ABC note.mixed Average", "5"],
    ]);
    it.each(probes.summaries.map((c) => [`${c.subset} ${c.prop} ${c.summary}`, c] as const))("%s", (title, c) => {
      const value = summarize(summaries, context, subsets[c.subset as keyof typeof subsets], c.prop, c.summary);
      expect(value.type).toBe(c.type);
      expect(toText(value)).toBe(DIVERGES.get(title) ?? c.string);
    });
  });
});

const note = (frontmatter: Record<string, unknown> | null): SnapshotFile => ({ ctime: 0, mtime: 0, size: 1, frontmatter, tags: [] });
const NOTES: Record<string, SnapshotFile> = {
  "p/A.md": note({ status: "todo", priority: 2 }),
  "p/B.md": note({ status: "doing", priority: 5 }),
  "p/C.md": note(null),
};

it("groups, limits and sums like the probe base Obsidian showed (Sum 5, Sum 2, total 7)", () => {
  const base = parseBase(`filters:
  and:
    - file.inFolder("p")
views:
  - type: table
    name: T
    groupBy:
      property: status
      direction: ASC
    sort:
      - property: status
        direction: ASC
      - property: priority
        direction: DESC
    limit: 2
    summaries:
      priority: Sum
`);
  const result = run(base, "T", NOTES, "p/P.base");
  expect(groupsOf(result)).toEqual([
    { key: "doing", rows: ["B"] },
    { key: "todo", rows: ["A"] },
  ]);
  const sum = (rows: readonly RowScope[]) => toText(summarize(base, result.context, rows, "priority", "Sum"));
  expect(result.groups?.map((g) => sum(g.rows))).toEqual(["5", "2"]);
  expect(sum(result.rows)).toBe("7");
  expect(summarize({ ...base, summaries: {} }, result.context, result.rows, "priority", "toString")).toEqual({ type: "Null" });
  expect(result.total).toBe(3);
  expect(result.expressions).toEqual(['file.inFolder("p")', "priority", "status", "status"]);
});

describe("the order of notes from several folders", () => {
  const files = {
    "p/Soups/Bread soup.md": note({ cuisine: "Italian" }),
    "p/Desserts/Tiramisu.md": note({ cuisine: "Italian" }),
    "p/Desserts/Apple crumble.md": note({ cuisine: "British" }),
    "p/Basics/Tomato sauce.md": note({ cuisine: "Italian" }),
    "p/Untitled.md": note({ cuisine: "Italian" }),
  };
  const runView = (settings: string) => run(parseBase(`views:\n  - {type: table, name: T, ${settings}}\n`), "T", files, "p/P.base");

  // All expected results are from comparisons with a vault in Obsidian 1.15.1, apart from the one with the limit.
  it("uses the paths if a sort gives equal values", () => {
    expect(names(runView("sort: [{property: cuisine, direction: DESC}]").rows)).toEqual([
      "Tomato sauce",
      "Tiramisu",
      "Bread soup",
      "Untitled",
      "Apple crumble",
    ]);
  });

  it.each(["order: [file.name]", "sort: []"])("uses the file names without a sort: %s", (settings) => {
    expect(names(runView(settings).rows)).toEqual(["Apple crumble", "Bread soup", "Tiramisu", "Tomato sauce", "Untitled"]);
  });

  it("uses the file names in groups without a sort", () => {
    expect(groupsOf(runView("groupBy: {property: cuisine, direction: DESC}"))).toEqual([
      { key: "Italian", rows: ["Bread soup", "Tiramisu", "Tomato sauce", "Untitled"] },
      { key: "British", rows: ["Apple crumble"] },
    ]);
  });

  it("uses the file names for a limit without a sort", () => {
    expect(names(runView("limit: 2").rows)).toEqual(["Apple crumble", "Bread soup"]);
  });
});

it("shows the groups of groupOrder in this order, also without rows, and hides the others", () => {
  const base = parseBase(
    'views:\n  - type: table\n    name: T\n    groupBy: {property: status, direction: ASC}\n    groupOrder: [todo, null, "done"]\n'
  );
  const result = run(base, "T", NOTES, "p/P.base");
  expect(groupsOf(result)).toEqual([
    { key: "todo", rows: ["A"] },
    { key: null, rows: ["C"] },
    { key: "done", rows: [] },
  ]);
  expect(names(result.rows)).toEqual(["A", "C"]);
});

describe("nested filter groups", () => {
  const filtered = (filters: string) =>
    names(run(parseBase(`filters: ${filters}\nviews: [{type: table, name: T}]\n`), "T", NOTES, "p/P.base").rows);

  it.each([
    ['{or: ["priority > 4", "status == \\"todo\\""]}', ["A", "B"]],
    ['{not: ["priority > 4", "status == \\"todo\\""]}', ["C"]],
    ['{and: [{or: ["priority > 1", "status.isEmpty()"]}, {not: ["priority == 2"]}]}', ["B", "C"]],
    ["{or: []}", []],
    ["{and: []}", ["A", "B", "C"]],
    // A row with an error does not pass, also in a "none of" group.
    ['{not: ["priority.nope()"]}', ["C"]],
  ])("%s", (filters, expected) => {
    expect(filtered(filters.replaceAll('\\"', "'").replaceAll("'todo'", '\\"todo\\"'))).toEqual(expected);
  });
});

describe("checkView", () => {
  const check = (text: string) => {
    const base = parseBase(text);
    return checkView(base, base.views?.[0] as BaseView);
  };
  const view = (settings: string) => `views:\n  - {type: table, name: T, ${settings}}\n`;
  const notSupported = { kind: "not-supported", name: "file.backlinks" };

  it.each([
    ["a column", view("order: [file.backlinks]")],
    ["a filter", `filters: file.backlinks.length > 1\n${view("order: [file.name]")}`],
    ["another way to write it", view("filters: 'this.file[\"backlinks\"].length > 1'")],
    [
      "a formula in a formula",
      `formulas: {a: formula.b + 1, b: 'file("x").backlinks.length'}\n${view("sort: [{property: formula.a, direction: ASC}]")}`,
    ],
    ["a custom summary", `summaries: {s: 'values.map(file.backlinks)'}\n${view("summaries: {x: s}")}`],
  ])("finds file.backlinks in %s", (_place, text) => {
    expect(check(text)).toEqual(notSupported);
  });

  it("accepts a property and a formula with this name, and formulas that the view does not use", () => {
    expect(check(`formulas: {backlinks: "1", unused: file.backlinks}\n${view("order: [backlinks, formula.backlinks]")}`)).toBeNull();
    expect(check(view("filters: note.backlinks > 1"))).toBeNull();
    expect(check(`formulas: {a: formula.b, b: formula.a}\n${view("order: [formula.a]")}`)).toBeNull();
  });

  it("finds a filter with a syntax error. A formula shows it in its cells.", () => {
    expect(check(view('filters: {and: ["status ==", "true"]}'))).toEqual({ kind: "syntax", expression: "status ==" });
    expect(check(`formulas: {a: "(("}\n${view("order: [formula.a]")}`)).toBeNull();
  });
});
