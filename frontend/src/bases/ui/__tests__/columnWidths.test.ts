import { describe, expect, it } from "vitest";
import type { BaseColumn, BaseRow } from "../../protocol";
import { type CellType, type CellValue, createCellFormatter } from "../../values";
import { fittedColumnWidth, fixedWidth, measureColumn, shareWidth, type WidthNeed, widthWithoutOutliers } from "../columnWidths";

const format = createCellFormatter("en-US");
/** Each character is 10 pixels wide. */
const text = (value: string) => value.length * 10;
const measure = { cell: text, heading: text };
/** Padding and border of a cell. */
const PADDING = 21;
/** The icon and the sort arrow. */
const HEADER = 23 + PADDING;

const column = (type: CellType, label = "A"): BaseColumn => ({ id: "note.a", label, type, source: "note" });
const rowsOf = (values: readonly CellValue[]): BaseRow[] => values.map((value, index) => ({ id: String(index), cells: [null, value] }));
const texts = (...lengths: number[]) => rowsOf(lengths.map((length) => ({ type: "text", value: "x".repeat(length) })));
const measured = (type: CellType, rows: readonly BaseRow[], label?: string, summary: { label: string; value: string } | null = null) =>
  measureColumn(column(type, label), 1, rows, summary, format, measure);

describe("widthWithoutOutliers", () => {
  it.each([
    { name: "ignores a few cells that are much longer", widths: [100, 110, 120, 130, 140, 150, 160, 400], expected: 160 },
    { name: "keeps a long cell if cutting it saves only little", widths: [100, 100, 100, 100, 140], expected: 140 },
    { name: "keeps long cells if there are many of them", widths: [100, 110, 120, 380, 390, 400], expected: 400 },
    { name: "keeps one cell", widths: [300], expected: 300 },
    { name: "accepts an empty column", widths: [], expected: 0 },
  ])("$name", ({ widths, expected }) => {
    expect(widthWithoutOutliers(widths)).toBe(expected);
  });
});

describe("measureColumn", () => {
  it("fits the header with its icon and the space for the sort arrow", () => {
    const header = "Servings".length * 10 + HEADER;
    expect(measured("text", texts(1), "Servings")).toEqual({ minimum: header, preferred: header, maximum: header });
  });

  it("does not make the column wider for an outlier", () => {
    expect(measured("text", texts(10, 11, 12, 12, 12, 40))).toEqual({ minimum: 110, preferred: 120 + PADDING, maximum: 120 + PADDING });
  });

  it("never cuts numbers, not even an outlier", () => {
    const rows = rowsOf([1, 2, 3, 4, 5, 123_456_789_012].map((value) => ({ type: "number", value })));
    const width = "123,456,789,012".length * 10 + PADDING;
    expect(measured("number", rows)).toEqual({ minimum: width, preferred: width, maximum: width });
  });

  it("limits long texts and long names of columns", () => {
    expect(measured("text", texts(200, 200))).toEqual({ minimum: 110, preferred: 320, maximum: 480 });
    expect(measured("text", texts(1), "x".repeat(100)).minimum).toBe(240);
  });

  it("can cut the label of a summary, but not its value", () => {
    const need = measured("text", texts(1), "A", { label: "Average:", value: "12345678" });
    expect(need.minimum).toBe(80 + 5 + PADDING);
    expect(need.preferred).toBe(80 + 5 + 80 + PADDING);
  });

  it("uses rows from the complete table", () => {
    const rows = texts(...Array.from({ length: 5_000 }, (_, index) => (index < 2_500 ? 10 : 29)));
    expect(measured("text", rows).preferred).toBe(290 + PADDING);
  });

  it("fits all content if the user asks for it", () => {
    expect(fittedColumnWidth(column("text"), 1, texts(5, 5, 5, 5, 70), format, measure)).toBe(700 + PADDING);
  });
});

describe("shareWidth", () => {
  const need = (minimum: number, preferred: number, maximum: number): WidthNeed => ({ minimum, preferred, maximum });
  const name = need(180, 240, 420);

  it("uses the preferred widths if the width of the table is not known", () => {
    expect(shareWidth([name, need(100, 200, 300)], 0)).toEqual([240, 200]);
    expect(shareWidth([], 500)).toEqual([]);
  });

  it("gives free space to the name first, then to the columns that need the least", () => {
    const needs = [name, need(100, 200, 400), need(100, 200, 230), fixedWidth(100)];
    expect(shareWidth(needs, 2_000)).toEqual([420, 400, 230, 100]);
    expect(shareWidth(needs, 1_000)).toEqual([420, 250, 230, 100]);
    expect(shareWidth(needs, 800)).toEqual([300, 200, 200, 100]);
  });

  it("shrinks the columns that can lose the most, and the name last, so that the table fits", () => {
    const needs = [name, need(100, 200, 200), need(100, 120, 200), fixedWidth(100)];
    expect(shareWidth(needs, 660)).toEqual([240, 200, 120, 100]);
    expect(shareWidth(needs, 600)).toEqual([240, 140, 120, 100]);
    expect(shareWidth(needs, 560)).toEqual([240, 110, 110, 100]);
    expect(shareWidth(needs, 500)).toEqual([200, 100, 100, 100]);
    for (let available = 480; available < 660; available += 1) {
      const total = shareWidth(needs, available).reduce((sum, width) => sum + width, 0);
      expect(total).toBeLessThanOrEqual(available);
      expect(total).toBeGreaterThan(available - needs.length);
    }
  });

  it("does not shrink the columns if the table scrolls anyway", () => {
    expect(shareWidth([name, need(100, 200, 200), need(100, 150, 200)], 379)).toEqual([240, 200, 150]);
  });
});
