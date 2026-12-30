import { describe, expect, it } from "vitest";
import type { BaseColumn, BaseGroup } from "../../protocol";
import { type CellValue, createCellFormatter } from "../../values";
import {
  buildTableItems,
  columnSuggestions,
  countFittingChips,
  firstRowItem,
  groupKey,
  groupPositionFor,
  initialColumnWidth,
} from "../tableModel";

const text = (value: string): CellValue => ({ type: "text", value });
const group = (value: CellValue, count: number): BaseGroup => ({ value, count, summaries: {} });
/** Each character is 10 pixels wide. */
const measure = (value: string) => value.length * 10;

describe("table items", () => {
  const order = Uint32Array.from([4, 2, 0, 3]);
  const groups = [group(text("A"), 1), group(text("B"), 2), group(null, 1)];

  it("puts group titles before their rows and hides the rows of collapsed groups", () => {
    expect([...buildTableItems(order, null, new Set()).items]).toEqual([4, 2, 0, 3]);
    expect(buildTableItems(order, groups, new Set())).toEqual({
      items: Int32Array.from([-1, 4, -2, 2, 0, -3, 3]),
      groupPositions: [0, 2, 5],
    });
    expect(buildTableItems(order, groups, new Set([groupKey(text("B")), groupKey(null)]))).toEqual({
      items: Int32Array.from([-1, 4, -2, -3]),
      groupPositions: [0, 2, 3],
    });
  });

  it("finds the group title of each item and the first note", () => {
    const { items, groupPositions } = buildTableItems(order, groups, new Set([groupKey(text("A"))]));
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
  const format = createCellFormatter("en-US");
  const column: BaseColumn = { id: "note.status", label: "Status", type: "text", source: "note" };
  const rows = [text("Done"), text("Open"), null, text("Open")].map((cell, index) => ({ id: String(index), cells: [cell] }));
  const status = rows.map((row) => ({ ...row, cells: [null, ...row.cells] }));

  it("chooses the first width from the content, the limits of the type, and the summary", () => {
    const long = [{ id: "1", cells: [null, text("x".repeat(100))] }];
    expect(initialColumnWidth(column, 1, status, "", format, measure)).toBe(114);
    expect(initialColumnWidth(column, 1, long, "", format, measure)).toBe(320);
    expect(initialColumnWidth(column, 1, status, "s".repeat(40), format, measure)).toBe(480);
  });

  it("suggests the most frequent values first", () => {
    expect(columnSuggestions(status, 1)).toEqual(["Open", "Done"]);
    expect(
      columnSuggestions(
        [
          { id: "1", cells: [{ type: "tags", items: ["a", "b"] }] },
          { id: "2", cells: [{ type: "tags", items: ["b"] }] },
        ],
        0
      )
    ).toEqual(["b", "a"]);
  });
});
