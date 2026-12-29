import type { CellType, CellValue } from "./values";

/** Messages between the table and its data source. In the finished feature, the source is the bases worker. */

export type ColumnSource = "note" | "file" | "formula";

export interface BaseColumn {
  /** Property ID as in the `.base` file, for example `note.status`. */
  id: string;
  label: string;
  /** Most frequent type in the column. Single cells can have a different type. */
  type: CellType;
  source: ColumnSource;
  /** Width from the base, in pixels. */
  width?: number;
}

export interface BaseRow {
  /** Path of the note. */
  id: string;
  /** One value for each column, in the same order. The first column is the name. */
  cells: readonly CellValue[];
}

export type SummaryKind = "average" | "earliest" | "latest" | "sum" | "checked";

export interface BaseSummary {
  kind: SummaryKind;
  value: CellValue;
}

/** Summaries by column ID. */
export type BaseSummaries = Readonly<Record<string, BaseSummary>>;

export interface BaseGroup {
  value: CellValue;
  /** The groups divide `order` into consecutive parts of this length. */
  count: number;
  summaries: BaseSummaries;
}

export interface SortKey {
  columnId: string;
  descending: boolean;
}

export type RowHeight = "short" | "medium" | "tall" | "extra-tall";

export interface BaseViewSettings {
  columns: readonly BaseColumn[];
  rowHeight: RowHeight;
  /** Number of notes before the search. */
  total: number;
}

export interface BaseResult {
  viewId: string;
  /** Missing if the table already has this revision. Then sort and search send only a new order. */
  data?: { revision: number; settings: BaseViewSettings; rows: readonly BaseRow[] };
  /** Indexes of the visible rows. */
  order: Uint32Array;
  groups: readonly BaseGroup[] | null;
  summaries: BaseSummaries;
  sort: readonly SortKey[];
}

export interface BaseQuery {
  viewId: string;
  /** `null` uses the sort order of the view. */
  sort: readonly SortKey[] | null;
  search: string;
}

export type BaseRequest =
  | { type: "open"; locale: string }
  /**
   * `revision` is the data that the table shows now, or `null`. The table can skip outdated results, so
   * the source must not assume that the table has all data that it sent.
   */
  | { type: "query"; requestId: number; query: BaseQuery; revision: number | null }
  | { type: "refresh" }
  | { type: "edit-cell"; requestId: number; rowId: string; columnId: string; value: CellValue };

export type BaseResponse =
  | { type: "base"; scope: string; views: readonly { id: string; name: string }[] }
  | { type: "progress"; read: number; total: number }
  /** The source could not answer. The table keeps the results that it shows. */
  | { type: "failed" }
  /** `requestId` is `null` if the data changed without a request from the table. */
  | { type: "result"; requestId: number | null; result: BaseResult }
  /**
   * Answers an edit immediately, before it is saved. `row` contains the new values of formulas. `orderChanged` is true
   * if the order, a group, or the filter result that the table shows is now out of date. `value` is the edited value as
   * the source stored it, because only the source knows all files that a link can use.
   */
  | {
      type: "cell-changed";
      requestId: number;
      value: CellValue;
      row: BaseRow;
      groups: readonly BaseGroup[] | null;
      summaries: BaseSummaries;
      orderChanged: boolean;
    }
  /** One save can include several edits of the same cell. */
  | { type: "cell-saved" | "cell-save-failed"; requestIds: readonly number[] };

/** Identifies a cell, independent of its position in the table. */
export const cellKey = (rowId: string, columnId: string): string => `${columnId}\n${rowId}`;

export interface BaseDataSource {
  post(request: BaseRequest): void;
  /** Stops all work and starts again without data. The subscriptions stay. The next request must be `open`. */
  restart(): void;
  /** Returns the function that ends the subscription. */
  subscribe(listener: (response: BaseResponse) => void): () => void;
}
