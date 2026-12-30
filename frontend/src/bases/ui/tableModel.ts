import { type LinkValue, linkToFile } from "../links";
import { ALIASES_PROPERTY, isSamePropertyName, TAGS_PROPERTY } from "../notes/properties";
import { type BaseColumn, type BaseGroup, type BaseRow, type RowReadOnlyReason, splitPropertyId } from "../protocol";
import type { TagCount } from "../tagSuggestions";
import { type CellFormatter, type CellType, type CellValue, type FixedValueReason, listItemText } from "../values";
import { BASE_TABLE, INITIAL_WIDTH_PX } from "./tableConstants";

/** Index of the header in the vertical position of the current cell. */
export const HEADER_ITEM = -1;

/**
 * The lines of the table below the header. A value of 0 or more is an index in the rows. A negative
 * value is a group title: `-1` is the first group.
 */
export type TableItems = Int32Array;

export const isGroupItem = (item: number): boolean => item < 0;
export const groupIndexOfItem = (item: number): number => -item - 1;

export function groupKey(value: CellValue): string {
  return JSON.stringify(value);
}

export function buildTableItems(
  order: Uint32Array,
  groups: readonly BaseGroup[] | null,
  collapsed: ReadonlySet<string>
): { items: TableItems; groupPositions: readonly number[] } {
  if (!groups) return { items: Int32Array.from(order), groupPositions: [] };
  const items: number[] = [];
  const groupPositions: number[] = [];
  let start = 0;
  groups.forEach((group, index) => {
    groupPositions.push(items.length);
    items.push(-(index + 1));
    if (!collapsed.has(groupKey(group.value))) {
      for (let position = start; position < start + group.count; position += 1) items.push(order[position] ?? 0);
    }
    start += group.count;
  });
  return { items: Int32Array.from(items), groupPositions };
}

/** Position of the group title that belongs to an item, or `null` without groups. */
export function groupPositionFor(groupPositions: readonly number[], item: number): number | null {
  let low = 0;
  let high = groupPositions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((groupPositions[middle] ?? 0) <= item) low = middle + 1;
    else high = middle;
  }
  return groupPositions[low - 1] ?? null;
}

/** Identifies a line of the table. It stays the same when the order changes. */
export function itemIdentity(value: number | undefined, rows: readonly BaseRow[], groups: readonly BaseGroup[] | null): string | null {
  if (value === undefined) return null;
  if (!isGroupItem(value)) return `row:${rows[value]?.id}`;
  return `group:${groupKey(groups?.[groupIndexOfItem(value)]?.value ?? null)}`;
}

/** The first note, because the user usually wants to open one. */
export function firstRowItem(items: TableItems): number {
  return Math.max(
    items.findIndex((item) => !isGroupItem(item)),
    0
  );
}

export type TextMeasurer = (text: string) => number;

const FALLBACK_CHARACTER_WIDTH_PX = 7.5;

/** Measures text without layout. The cache is useful because values such as tags repeat in many rows. */
export function createTextMeasurer(font: string): TextMeasurer {
  const context = typeof OffscreenCanvas === "undefined" ? null : new OffscreenCanvas(1, 1).getContext("2d");
  if (context) context.font = font;
  const widths = new Map<string, number>();
  return (text) => {
    let width = widths.get(text);
    if (width === undefined) {
      width = context ? context.measureText(text).width : text.length * FALLBACK_CHARACTER_WIDTH_PX;
      widths.set(text, width);
    }
    return width;
  };
}

const CHIP_BORDER_PX = 2;
const chipWidth = (label: string, measure: TextMeasurer) => measure(label) + 2 * BASE_TABLE.CHIP_PADDING_PX + CHIP_BORDER_PX;

/** Space for the `+3` label and the gap before it. */
export const moreChipWidth = (count: number, measure: TextMeasurer): number =>
  Math.ceil(BASE_TABLE.CHIP_GAP_PX + chipWidth(`+${count}`, measure));

/** Number of chips that fit in the cell, together with the `+3` label if some do not fit. */
export function countFittingChips(labels: readonly string[], width: number, lines: number, measure: TextMeasurer): number {
  let line = 1;
  let used = 0;
  for (let index = 0; index < labels.length; index += 1) {
    const chip = Math.min(chipWidth(labels[index] ?? "", measure), width);
    const remaining = labels.length - index - 1;
    const isLastLine = () => line === lines;
    const reserve = () => (isLastLine() && remaining > 0 ? moreChipWidth(remaining, measure) : 0);
    const start = used === 0 ? 0 : used + BASE_TABLE.CHIP_GAP_PX;
    if (start + chip + reserve() <= width) {
      used = start + chip;
      continue;
    }
    if (isLastLine()) return Math.max(index, 1);
    line += 1;
    used = chip;
    if (used + reserve() > width) return Math.max(index, 1);
  }
  return labels.length;
}

function contentWidth(value: CellValue, isName: boolean, format: CellFormatter, measure: TextMeasurer): number {
  if (value?.type === "list" || value?.type === "tags") {
    return value.items.reduce((sum, item) => sum + chipWidth(listItemText(item), measure) + BASE_TABLE.CHIP_GAP_PX, 0);
  }
  return measure(format(value)) + (isName ? BASE_TABLE.ICON_PX + BASE_TABLE.ICON_GAP_PX : 0);
}

function widestCell(rows: readonly BaseRow[], column: number, sample: number, format: CellFormatter, measure: TextMeasurer): number {
  let widest = 0;
  for (let index = 0; index < Math.min(rows.length, sample); index += 1) {
    widest = Math.max(widest, contentWidth(rows[index]?.cells[column] ?? null, column === 0, format, measure));
  }
  // One extra pixel, because text widths are not whole pixels.
  return Math.ceil(widest) + 2 * BASE_TABLE.CELL_PADDING_PX + 1;
}

export const clampColumnWidth = (width: number): number =>
  Math.round(Math.min(BASE_TABLE.MAX_COLUMN_WIDTH_PX, Math.max(BASE_TABLE.MIN_COLUMN_WIDTH_PX, width)));

/** Summary values use bold text, which is wider than the measured text. */
const SUMMARY_WIDTH_FACTOR = 1.15;

const headerWidth = (column: BaseColumn, measure: TextMeasurer) =>
  measure(column.label) + BASE_TABLE.HEADER_EXTRA_PX + 2 * BASE_TABLE.CELL_PADDING_PX;

/** First width of a column that has no width in the base. `summary` is the text below the column. */
export function initialColumnWidth(
  column: BaseColumn,
  index: number,
  rows: readonly BaseRow[],
  summary: string,
  format: CellFormatter,
  measure: TextMeasurer
): number {
  const [minimum, maximum] = INITIAL_WIDTH_PX[index === 0 ? "name" : shownType(column)];
  const content = widestCell(rows, index, BASE_TABLE.WIDTH_SAMPLE_ROWS, format, measure);
  const summaryWidth = summary ? measure(summary) * SUMMARY_WIDTH_FACTOR + 2 * BASE_TABLE.CELL_PADDING_PX : 0;
  return clampColumnWidth(Math.max(summaryWidth, Math.min(maximum, Math.max(minimum, headerWidth(column, measure), content))));
}

export function fittedColumnWidth(
  column: BaseColumn,
  index: number,
  rows: readonly BaseRow[],
  format: CellFormatter,
  measure: TextMeasurer
): number {
  return clampColumnWidth(Math.max(headerWidth(column, measure), widestCell(rows, index, BASE_TABLE.FIT_SAMPLE_ROWS, format, measure)));
}

function byFrequency(values: Iterable<string>): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].sort(([, left], [, right]) => right - left).map(([value]) => value);
}

/** Values of a column for suggestions. The most frequent values come first. */
export function columnSuggestions(rows: readonly BaseRow[], column: number): string[] {
  return byFrequency(
    rows.flatMap((row) => {
      const value = row.cells[column] ?? null;
      return value?.type === "text" ? [value.value] : value?.type === "list" || value?.type === "tags" ? value.items : [];
    })
  );
}

/** Files that the column already uses. The most frequent files come first. */
export function linkSuggestions(rows: readonly BaseRow[], column: number): LinkValue[] {
  const used = rows.flatMap((row) => {
    const value = row.cells[column] ?? null;
    return value?.type === "link" && value.target !== null ? [value.target] : [];
  });
  return byFrequency(used).map(linkToFile);
}

export type FindFiles = (text: string) => Promise<readonly LinkValue[]>;

export interface CellSuggestions {
  texts: readonly string[];
  /** Files that the column already uses. */
  links: readonly LinkValue[];
  /** Searches all files of the vault or folder. */
  findFiles: FindFiles;
  /** Tags of all notes, with the most used tag first. */
  tags: readonly TagCount[];
}

export function cellSuggestions(
  rows: readonly BaseRow[],
  column: number,
  type: CellType,
  shared: Pick<CellSuggestions, "findFiles" | "tags">
): CellSuggestions {
  return {
    ...shared,
    texts: type === "text" || type === "list" ? columnSuggestions(rows, column) : [],
    links: type === "link" ? linkSuggestions(rows, column) : [],
  };
}

/** A column without values looks like a text column. */
export const shownType = (column: BaseColumn): CellType => column.type ?? "text";

/** Obsidian expects these types for these names. */
function fixedPropertyType(column: BaseColumn): CellType | null {
  const { name } = splitPropertyId(column.id);
  if (isSamePropertyName(name, TAGS_PROPERTY)) return "tags";
  return isSamePropertyName(name, ALIASES_PROPERTY) ? "list" : null;
}

/**
 * The type for the editor. It comes from the current value. An empty cell uses the most frequent type of the column,
 * or the type of a value that the user entered since the last query. `null`: the user must choose the type.
 */
export function editedType(column: BaseColumn, index: number, value: CellValue, rows: readonly BaseRow[]): CellType | null {
  const typeOf = (known: CellValue | undefined) => (known && known.type !== "error" ? known.type : null);
  const own = typeOf(value) ?? column.type ?? fixedPropertyType(column);
  if (own) return own;
  for (const { cells } of rows) {
    const type = typeOf(cells[index]);
    if (type) return type;
  }
  return null;
}

/** The opposite value of a checkbox. An empty cell becomes "Yes". */
export const toggledCheckbox = (value: CellValue): CellValue => ({
  type: "checkbox",
  value: !(value?.type === "checkbox" && value.value),
});

/** Why the user cannot change a cell. */
export type EditRefusal =
  | { kind: "connection" }
  | { kind: "file" }
  | { kind: "formula" }
  | { kind: "row"; reason: RowReadOnlyReason }
  | { kind: "value"; reason: FixedValueReason };

/** `null` means that the user can change the cell. `readOnly` means that the user cannot write to the connection. */
export function editRefusal(column: BaseColumn, row: BaseRow, value: CellValue, readOnly: boolean): EditRefusal | null {
  if (column.source !== "note") return { kind: column.source };
  if (readOnly) return { kind: "connection" };
  if (row.readOnly) return { kind: "row", reason: row.readOnly };
  return (value?.type === "text" || value?.type === "list") && value.fixed ? { kind: "value", reason: value.fixed } : null;
}
