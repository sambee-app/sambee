import { describe, expect, it } from "vitest";
import type { BaseGroup } from "../../protocol";
import type { CellValue } from "../../values";
import { buildTableItems, columnSuggestions, countFittingChips, firstRowItem, groupPositionFor, linkSuggestions } from "../tableModel";

const text = (value: string): CellValue => ({ type: "text", value });
const group = (id: string, count: number): BaseGroup => ({ id, value: text(id), count, summaries: {} });
/** Each character is 10 pixels wide. */
const measure = (value: string) => value.length * 10;

describe("table items", () => {
  const order = Uint32Array.from([4, 2, 0, 3]);
  const groups = [group("A", 1), group("B", 2), group("C", 1)];

  it("puts group titles before their rows and hides the rows of collapsed groups", () => {
    expect([...buildTableItems(order, null, new Set()).items]).toEqual([4, 2, 0, 3]);
    expect(buildTableItems(order, groups, new Set())).toEqual({
      items: Int32Array.from([-1, 4, -2, 2, 0, -3, 3]),
      groupPositions: [0, 2, 5],
    });
    expect(buildTableItems(order, groups, new Set(["B", "C"]))).toEqual({
      items: Int32Array.from([-1, 4, -2, -3]),
      groupPositions: [0, 2, 3],
    });
  });

  it("finds the group title of each item and the first note", () => {
    const { items, groupPositions } = buildTableItems(order, groups, new Set(["A"]));
    expect([...items.keys()].map((item) => groupPositionFor(groupPositions, item))).toEqual([0, 1, 1, 1, 4, 4]);
    expect(groupPositionFor([], 3)).toBeNull();
    expect(firstRowItem(items)).toBe(2);
    expect(firstRowItem(new Int32Array())).toBe(0);
  });
});

describe("chips in a cell", () => {
  // A chip needs 16 pixels in addition to its text. The gap is 4 pixels.
  it.each([
    { labels: ["aa", "bb"], width: 76, lines: 1, visible: 2 },
    { labels: ["aa", "bb"], width: 75, lines: 1, visible: 1 },
    { labels: ["aa", "bb", "cc"], width: 116, lines: 1, visible: 3 },
    { labels: ["aa", "bb", "cc"], width: 115, lines: 1, visible: 1 },
    { labels: ["a very long label", "bb"], width: 60, lines: 1, visible: 1 },
    { labels: ["aa", "bb", "cc", "dd"], width: 80, lines: 2, visible: 4 },
    { labels: ["aa", "bb", "cc", "dd", "ee"], width: 80, lines: 2, visible: 3 },
    { labels: [], width: 80, lines: 1, visible: 0 },
  ])("shows $visible of $labels in $width pixels and $lines lines", ({ labels, width, lines, visible }) => {
    expect(countFittingChips(labels, width, lines, measure)).toBe(visible);
  });
});

describe("columns", () => {
  /** Rows with these values in the second column. */
  const rowsWith = (...values: CellValue[]) => values.map((value, index) => ({ id: String(index), cells: [null, value] }));
  const link = (target: string | null): CellValue => ({ type: "link", text: "Alias", target });

  it("suggests each value one time, in the order of a sorted column", () => {
    const values = ["Week 10", "open", "Öl", "Week 9", "open", "Paid"].map(text);
    expect(columnSuggestions(rowsWith(...values, null), 1)).toEqual(["Öl", "open", "Paid", "Week 9", "Week 10"]);
  });

  it("sorts the items of lists by their visible text", () => {
    const rows = rowsWith({ type: "list", items: ["salt", "[[Basics/Water|Ice]]"] }, { type: "list", items: ["Butter", "salt"] });
    expect(columnSuggestions(rows, 1)).toEqual(["Butter", "[[Basics/Water|Ice]]", "salt"]);
  });

  it("sorts linked files by their names, and then by their folders", () => {
    const rows = rowsWith(link("People/Zoe.md"), link("Team/Anna.md"), link("People/Anna.md"), link("Team/Anna.md"), link(null));
    expect(linkSuggestions(rows, 1).map(({ target }) => target)).toEqual(["People/Anna.md", "Team/Anna.md", "People/Zoe.md"]);
  });
});
