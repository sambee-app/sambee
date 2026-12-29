import type { RowHeight } from "../protocol";

export const BASE_TABLE = {
  HEADER_HEIGHT_PX: 36,
  HEADER_HEIGHT_TOUCH_PX: 48,
  LINE_HEIGHT_PX: 20,
  CELL_PADDING_PX: 10,
  CHIP_PADDING_PX: 7,
  CHIP_GAP_PX: 4,
  ICON_PX: 18,
  ICON_GAP_PX: 8,
  /** Space for the sort arrow in the header. */
  HEADER_EXTRA_PX: 34,
  MIN_COLUMN_WIDTH_PX: 56,
  MAX_COLUMN_WIDTH_PX: 1200,
  RESIZE_HANDLE_PX: 9,
  RESIZE_STEP_PX: 24,
  /** On narrow screens, the other columns need space too. */
  NAME_MAX_SHARE_COMPACT: 0.45,
  /** Rows that decide the first width of a column. */
  WIDTH_SAMPLE_ROWS: 50,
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

/** Limits for the first width of a column, by type. */
export const INITIAL_WIDTH_PX = {
  name: [200, 380],
  text: [96, 320],
  number: [88, 140],
  date: [112, 160],
  datetime: [160, 220],
  checkbox: [88, 120],
  list: [140, 280],
  tags: [140, 280],
  link: [120, 260],
} as const satisfies Record<string, readonly [number, number]>;

/** Do not show that a save runs before this time. The new value is already visible. */
export const SAVING_INDICATOR_DELAY_MS = 1_000;

/** Do not show a loading indicator for a shorter wait. */
export const LOADING_INDICATOR_DELAY_MS = 200;
