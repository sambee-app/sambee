import type { BaseColumn, BaseRow } from "../protocol";
import { type CellFormatter, type CellType, type CellValue, listItemText } from "../values";
import { BASE_TABLE, COLUMN_WIDTH_LIMITS_PX } from "./tableConstants";
import { chipWidth, shownType, type TextMeasurer } from "./tableModel";

/** Automatic column widths: what each column needs, and how the columns share the width of the table. */

/** The widths in pixels that are useful for a column. */
export interface WidthNeed {
  /** The smallest width at which the column is still useful. */
  minimum: number;
  /** The normal width: all content fits, except for a few cells that are much longer than the others. */
  preferred: number;
  /** Useful only if the table has free space. It is larger than `preferred` if many cells are long. */
  maximum: number;
}

/** The fonts of the header and of the cells are different. */
export interface TextMeasurers {
  cell: TextMeasurer;
  /** For the header and the summaries. */
  heading: TextMeasurer;
}

/** The parts of the text below a column. */
export interface SummaryText {
  label: string;
  value: string;
}

export const clampColumnWidth = (width: number): number =>
  Math.round(Math.min(BASE_TABLE.MAX_COLUMN_WIDTH_PX, Math.max(BASE_TABLE.MIN_COLUMN_WIDTH_PX, width)));

/** Text widths are not whole pixels. */
const withPadding = (content: number) => Math.ceil(content) + 2 * BASE_TABLE.CELL_PADDING_PX + BASE_TABLE.CELL_BORDER_PX;

const HEADER_EXTRA_PX =
  BASE_TABLE.HEADER_ICON_PX +
  BASE_TABLE.HEADER_ICON_GAP_PX +
  BASE_TABLE.SORT_GAP_PX +
  BASE_TABLE.SORT_ARROW_PX -
  BASE_TABLE.SORT_OVERLAP_PX;
/** The width always includes the space for the sort arrow. Thus, sorting never moves a column or cuts its name. */
const headerWidth = (column: BaseColumn, measure: TextMeasurer) => withPadding(measure(column.label) + HEADER_EXTRA_PX);

function contentWidth(value: CellValue, isName: boolean, format: CellFormatter, measure: TextMeasurer): number {
  if (value?.type === "list" || value?.type === "tags") {
    const chips = value.items.reduce((sum, item) => sum + chipWidth(listItemText(item), measure), 0);
    return chips + BASE_TABLE.CHIP_GAP_PX * Math.max(value.items.length - 1, 0);
  }
  return measure(format(value)) + (isName ? BASE_TABLE.ICON_PX + BASE_TABLE.ICON_GAP_PX : 0);
}

/** The widths of the cells that are not empty, from narrow to wide. A large table uses rows from all its parts. */
function contentWidths(
  rows: readonly BaseRow[],
  column: number,
  sample: number,
  format: CellFormatter,
  measure: TextMeasurer
): readonly number[] {
  const step = Math.max(1, rows.length / sample);
  const widths: number[] = [];
  for (let position = 0; position < rows.length; position += step) {
    const value = rows[Math.floor(position)]?.cells[column] ?? null;
    if (value !== null) widths.push(withPadding(contentWidth(value, column === 0, format, measure)));
  }
  return widths.sort((left, right) => left - right);
}

/**
 * The largest width that is not an outlier. As in a box plot, an outlier is far above the middle half of the values.
 * It must also be worth it: a cut text for a few pixels does not help.
 */
export function widthWithoutOutliers(sorted: readonly number[]): number {
  const quantile = (share: number) => sorted[Math.floor((sorted.length - 1) * share)] ?? 0;
  const upper = quantile(0.75);
  const limit = upper + Math.max(BASE_TABLE.OUTLIER_RANGE_FACTOR * (upper - quantile(0.25)), BASE_TABLE.OUTLIER_MIN_SAVING_PX);
  return sorted.findLast((width) => width <= limit) ?? 0;
}

/** Types without limits, for example numbers and dates. A cut number looks like a different number. */
const limitsOf = (column: BaseColumn, index: number) => {
  const type: CellType | "name" = index === 0 ? "name" : shownType(column);
  return type in COLUMN_WIDTH_LIMITS_PX ? COLUMN_WIDTH_LIMITS_PX[type as keyof typeof COLUMN_WIDTH_LIMITS_PX] : null;
};

export function measureColumn(
  column: BaseColumn,
  index: number,
  rows: readonly BaseRow[],
  summary: SummaryText | null,
  format: CellFormatter,
  measure: TextMeasurers
): WidthNeed {
  const contents = contentWidths(rows, index, BASE_TABLE.WIDTH_SAMPLE_ROWS, format, measure.cell);
  const limits = limitsOf(column, index);
  const content = limits ? widthWithoutOutliers(contents) : (contents.at(-1) ?? 0);
  const header = Math.min(headerWidth(column, measure.heading), BASE_TABLE.HEADER_MAX_WIDTH_PX);
  // The label of a summary can be cut, because it is also in the tooltip. A cut value is wrong.
  const summaryValue = summary ? withPadding(BASE_TABLE.SUMMARY_GAP_PX + measure.heading(summary.value)) : 0;
  const summaryLabel = summary ? Math.ceil(measure.heading(summary.label)) : 0;
  const atLeast = (width: number, limit = Number.POSITIVE_INFINITY) =>
    clampColumnWidth(Math.max(header, summaryValue + width, Math.min(content, limit)));
  return {
    minimum: atLeast(0, limits?.minimum),
    preferred: atLeast(summaryLabel, limits?.preferred),
    maximum: atLeast(summaryLabel, limits?.maximum),
  };
}

export const limitNeed = ({ minimum, preferred, maximum }: WidthNeed, limit: number): WidthNeed => ({
  minimum: Math.min(minimum, limit),
  preferred: Math.min(preferred, limit),
  maximum: Math.min(maximum, limit),
});

/** The user or the base chose this width. */
export const fixedWidth = (width: number): WidthNeed => ({ minimum: width, preferred: width, maximum: width });

/** While Sambee reads the notes for the first time, columns only grow. */
export const largerNeed = (left: WidthNeed, right: WidthNeed): WidthNeed => ({
  minimum: Math.max(left.minimum, right.minimum),
  preferred: Math.max(left.preferred, right.preferred),
  maximum: Math.max(left.maximum, right.maximum),
});

const sum = (widths: readonly number[]) => widths.reduce((total, width) => total + width, 0);

/**
 * Gives each column a part of its `missing` width. The first column is the name, which identifies the note, so it comes
 * first. Of the others, the columns that miss the least become complete, and the rest get equal parts.
 */
function distribute(missing: readonly number[], pixels: number): number[] {
  const given = missing.map(() => 0);
  const [name = 0, ...others] = missing.keys();
  let left = pixels;
  const give = (index: number, part: number) => {
    given[index] = Math.min(missing[index] ?? 0, Math.floor(part));
    left -= given[index];
  };
  give(name, left);
  others
    .sort((first, second) => (missing[first] ?? 0) - (missing[second] ?? 0))
    .forEach((index, position) => {
      give(index, left / (others.length - position));
    });
  return given;
}

/**
 * Divides the width of the table between its columns. `available` is 0 if the width of the table is not known.
 *
 * - If there is free space, columns with long cells grow.
 * - If the table is too wide, columns shrink, but only if the table then fits. A table with narrow columns that still
 *   scrolls is worse than a table with readable columns that scrolls.
 */
export function shareWidth(needs: readonly WidthNeed[], available: number): number[] {
  const minimum = needs.map((need) => need.minimum);
  const preferred = needs.map((need) => need.preferred);
  if (needs.length === 0 || available <= 0 || sum(minimum) > available) return preferred;
  const [from, to] = sum(preferred) <= available ? [preferred, needs.map((need) => need.maximum)] : [minimum, preferred];
  const added = distribute(
    from.map((width, index) => (to[index] ?? width) - width),
    available - sum(from)
  );
  return from.map((width, index) => width + (added[index] ?? 0));
}

/** For "Fit to content". The user asks for it, so there are no limits for the type. */
export function fittedColumnWidth(
  column: BaseColumn,
  index: number,
  rows: readonly BaseRow[],
  format: CellFormatter,
  measure: TextMeasurers
): number {
  const widest = contentWidths(rows, index, BASE_TABLE.FIT_SAMPLE_ROWS, format, measure.cell).at(-1) ?? 0;
  return clampColumnWidth(Math.max(headerWidth(column, measure.heading), widest));
}
