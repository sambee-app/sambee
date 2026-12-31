import type { RowHeight } from "../protocol";

export const BASE_TABLE = {
  HEADER_HEIGHT_PX: 36,
  HEADER_HEIGHT_TOUCH_PX: 48,
  LINE_HEIGHT_PX: 20,
  CELL_PADDING_PX: 10,
  CELL_BORDER_PX: 1,
  CHIP_PADDING_PX: 7,
  CHIP_GAP_PX: 4,
  ICON_PX: 18,
  ICON_GAP_PX: 8,
  HEADER_ICON_PX: 14,
  HEADER_ICON_GAP_PX: 5,
  SORT_ARROW_PX: 9,
  SORT_GAP_PX: 2,
  /** The sort arrow uses a part of the padding, so that it needs less additional width. */
  SORT_OVERLAP_PX: 7,
  /** The name of a property can be a complete sentence. */
  HEADER_MAX_WIDTH_PX: 240,
  /** The label is above the value. On touch screens, the summaries below the table are as high as the header. */
  SUMMARY_HEIGHT_PX: 44,
  SUMMARY_LABEL_FONT_PX: 11,
  SUMMARY_LABEL_LINE_PX: 14,
  MIN_COLUMN_WIDTH_PX: 56,
  MAX_COLUMN_WIDTH_PX: 1200,
  RESIZE_HANDLE_PX: 9,
  RESIZE_STEP_PX: 24,
  /** On narrow screens, the other columns need space too. */
  NAME_MAX_SHARE_COMPACT: 0.45,
  /** Rows that decide the automatic width of a column. */
  WIDTH_SAMPLE_ROWS: 200,
  /** The usual factor of a box plot. */
  OUTLIER_RANGE_FACTOR: 1.5,
  /** A long cell is an outlier only if the column becomes narrower by more than this. */
  OUTLIER_MIN_SAVING_PX: 48,
  /** Rows that "Fit to content" measures. */
  FIT_SAMPLE_ROWS: 2_000,
  ROW_OVERSCAN: 8,
  COLUMN_OVERSCAN: 2,
  /** A column can have thousands of different values. More suggestions make the list slow, and the user types instead. */
  MAX_SUGGESTIONS: 100,
  /** The list can be wider than a narrow column, so that short values stay on one line. */
  SUGGESTIONS_MIN_WIDTH_PX: 200,
} as const;

export const ROW_LINES: Readonly<Record<RowHeight, number>> = { short: 1, medium: 2, tall: 4, "extra-tall": 6 };

/**
 * Limits for the automatic width of columns whose cells can be cut. `minimum`: the column shrinks to this width if the
 * table is too wide. `preferred`: the normal limit. `maximum`: the limit if the table has free space.
 */
export const COLUMN_WIDTH_LIMITS_PX = {
  name: { minimum: 180, preferred: 380, maximum: 560 },
  text: { minimum: 110, preferred: 320, maximum: 480 },
  link: { minimum: 110, preferred: 260, maximum: 400 },
  list: { minimum: 120, preferred: 260, maximum: 420 },
  tags: { minimum: 120, preferred: 260, maximum: 420 },
} as const satisfies Record<string, { minimum: number; preferred: number; maximum: number }>;

/** Do not show that a save runs before this time. The new value is already visible. */
export const SAVING_INDICATOR_DELAY_MS = 1_000;

/** Do not show a loading indicator for a shorter wait. */
export const LOADING_INDICATOR_DELAY_MS = 200;

/** The table looks for changes by other programs again and again. See `useAutomaticCheck`. */
export const AUTOMATIC_CHECK = {
  /** The time between the end of a check and the start of the next one. */
  PAUSE_MS: 5_000,
  /** The pause is this number of times as long as the last check, so that large folders do not overload a slow server. */
  PAUSE_FACTOR: 20,
  MAX_PAUSE_MS: 120_000,
  PAUSE_AFTER_FAILURE_MS: 30_000,
} as const;
