import type { BaseDraft } from "./baseDraft";
import type { BaseFileProblem } from "./engine/format/file";
import type { LinkValue } from "./links";
import type { NoteIndexProblem } from "./noteIndexState";
import type { NoteReadError } from "./noteScan";
import type { TagCount } from "./tagSuggestions";
import type { CellType, CellValue } from "./values";

/** Messages between the table and its data source. */

export type ColumnSource = "note" | "file" | "formula";

export interface BaseColumn {
  /** Property ID as in the `.base` file, for example `note.status`. */
  id: string;
  label: string;
  /** Most frequent type in the column. Single cells can have a different type. `null` if the column has no values. */
  type: CellType | null;
  source: ColumnSource;
}

/** Widths in pixels, by column ID. */
export type ColumnWidths = Readonly<Record<string, number>>;

/** The parts of a complete property ID. */
export function splitPropertyId(id: string): { source: ColumnSource; name: string } {
  const dot = id.indexOf(".");
  return { source: id.slice(0, dot) as ColumnSource, name: id.slice(dot + 1) };
}

/** Why users cannot change a complete row. `unread`: the first update did not read this note yet. */
export type RowReadOnlyReason = "not-a-note" | "unread" | "invalid-properties" | NoteReadError;

export interface BaseRow {
  /** Path of the file. */
  id: string;
  /** One value for each column, in the same order. The first column is the name. */
  cells: readonly CellValue[];
  readOnly?: RowReadOnlyReason;
}

/** A base can also contain images and other files. */
export const isNoteRow = (row: BaseRow): boolean => row.readOnly !== "not-a-note";

export const SUMMARY_KINDS = [
  "average",
  "sum",
  "min",
  "max",
  "median",
  "stddev",
  "range",
  "earliest",
  "latest",
  "checked",
  "unchecked",
  "empty",
  "filled",
  "unique",
] as const;
export type SummaryKind = (typeof SUMMARY_KINDS)[number];

/** `name` is a summary that the base defines. */
export type BaseSummary = { kind: SummaryKind; value: CellValue } | { kind: "custom"; name: string; value: CellValue };

/** Summaries by column ID. */
export type BaseSummaries = Readonly<Record<string, BaseSummary>>;

export interface BaseGroup {
  /** Different groups can show the same value. */
  id: string;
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
  /** Number of rows before the search. */
  total: number;
  /** The layout in Obsidian, if it is not a table. For example, `cards`. */
  otherLayout?: string;
  /** The worker still reads the notes for the first time, so many values can be missing. */
  early?: boolean;
}

export interface BaseResult {
  viewId: string;
  /** Missing if the table already has this revision. Then a new sort order or a search sends only the order. */
  data?: { revision: string; settings: BaseViewSettings; rows: readonly BaseRow[] };
  /** Indexes of the visible rows. */
  order: Uint32Array;
  groups: readonly BaseGroup[] | null;
  summaries: BaseSummaries;
  /** Widths from the base. They are not a part of `data`, because they change without new rows. */
  widths: ColumnWidths;
}

/** All other settings of the view are in the text of the base. */
export interface BaseQuery {
  viewId: string;
  search: string;
}

/** Why the base, or one view of it, cannot be shown. */
export type BaseProblem =
  /** The file of the base cannot be read. */
  | { kind: "file"; reason: "missing" | "access-denied" | "connection" }
  | { kind: "invalid"; problem: BaseFileProblem; line: number; setting: string | null }
  | { kind: "not-supported"; name: string }
  | { kind: "syntax"; expression: string }
  /** The expression did not end in time. */
  | { kind: "slow"; expression: string }
  /** There are no notes. `path` is the folder without access. */
  | { kind: "notes"; problem: NoteIndexProblem; path: string | null }
  /** The browser did not run the worker. */
  | { kind: "not-started" }
  | { kind: "stopped" };

/** A list that can be too long. `count` is the complete number. */
export interface NamedItems<Item> {
  items: readonly Item[];
  count: number;
}

export interface IncompleteNote {
  path: string;
  reason: NoteReadError | "invalid-properties";
}

/** What the table knows about the notes, and what is missing. */
export interface BaseStatus {
  /** The update that runs now. `waiting`: the server works for another base of this user. */
  update: { phase: "waiting" | "listing" | "reading"; read: number; total: number } | null;
  /** Why the last update did not finish. */
  problem: NoteIndexProblem | null;
  /** False until all notes were read one time. */
  complete: boolean;
  /** The end of the last complete update, in milliseconds. */
  updatedAt: number | null;
  /**
   * The table looks for changes by itself after this number of milliseconds. `null`: this is too slow for the server or the
   * connection, so only the user starts it.
   */
  checkPause: number | null;
  notes: { read: number; total: number };
  incompleteNotes: NamedItems<IncompleteNote>;
  deniedFolders: NamedItems<string>;
  /** Files with names that Sambee cannot use. */
  unsafeNames: number;
  /** For suggestions in cells. */
  tags: readonly TagCount[];
}

/** Why a cell was not saved. The note still has its old value. */
export type CellSaveProblem =
  | { kind: "locked" }
  /** Another program changed the property. `value` is the value in the note now. */
  | { kind: "changed"; value: CellValue }
  | { kind: "missing" }
  | { kind: "access-denied" }
  | { kind: "connection" }
  /** Another program changed other parts of the note before each attempt to write. */
  | { kind: "conflict" }
  /** The properties of the note are invalid now, or their layout does not permit a change of single lines. */
  | { kind: "layout" };

export interface CellId {
  rowId: string;
  columnId: string;
}

export type BaseRequest =
  | { type: "open" }
  /**
   * `revision` is the data that the table shows now, or `null`. The table can skip outdated results, so
   * the source must not assume that the table has all data that it sent.
   */
  | { type: "query"; requestId: number; query: BaseQuery; revision: string | null }
  /** The user wants to see the changes of other programs now. */
  | { type: "refresh" }
  /** The same as `refresh`, but the table sends it by itself. It must answer with a status, also if nothing changed. */
  | { type: "check" }
  /** Deletes the stored notes and reads all of them again. */
  | { type: "rebuild" }
  /** `previous` is the value that the user saw. */
  | ({ type: "edit-cell"; requestId: number; value: CellValue; previous: CellValue } & CellId)
  /**
   * Restores the value before the edit with the number `undoOf`. `value` is what the table showed before this edit, and
   * `previous` is what it showed after this edit.
   */
  | ({ type: "undo-cell"; requestId: number; undoOf: number; value: CellValue; previous: CellValue } & CellId)
  /** Saves a failed value again. `replace` also replaces a value that another program wrote. */
  | ({ type: "retry-cell"; replace: boolean } & CellId)
  /** Gives up a failed value. */
  | ({ type: "discard-cell" } & CellId);

export interface CellChange {
  /** All rows with new values. A formula can also use the values of other notes. */
  rows: readonly BaseRow[];
  groups: readonly BaseGroup[] | null;
  summaries: BaseSummaries;
  /** True if the order, a group, or the filter result that the table shows is now out of date. */
  orderChanged: boolean;
}

export type BaseResponse =
  /** `scope` is the path of the vault or folder. It is empty for the root of the connection. */
  | { type: "base"; scope: string; views: readonly { id: string; name: string }[] }
  | { type: "status"; status: BaseStatus }
  /** `requestId` is set if only this view has the problem. Otherwise, the table keeps the results that it shows. */
  | { type: "failed"; requestId: number | null; problem: BaseProblem }
  /** `requestId` is `null` if the data changed without a request from the table. */
  | { type: "result"; requestId: number | null; result: BaseResult }
  /**
   * Answers an edit immediately, before it is saved. `value` is the edited value as the source stored it, because only
   * the source knows all files that a link can use. `requestId` is `null` after a discarded edit.
   */
  | ({ type: "cell-changed"; requestId: number | null; value: CellValue } & CellId & CellChange)
  /** Values changed after a save, for example the modified time. The rows stay at their positions. */
  | ({ type: "rows-changed" } & CellChange)
  /** One save can include several edits of the same cell. */
  | { type: "cell-saved"; requestIds: readonly number[] }
  | { type: "cell-save-failed"; requestIds: readonly number[]; problem: CellSaveProblem };

/** Identifies a cell, independent of its position in the table. */
export const cellKey = (rowId: string, columnId: string): string => `${columnId}\n${rowId}`;

export interface BaseDataSource {
  /** The base with the unsaved changes of the user. After a change, the table sends a new `query`. */
  readonly draft: BaseDraft;
  post(request: BaseRequest): void;
  /** Stops all work and starts again without data. The subscriptions stay. The next request must be `open`. */
  restart(): void;
  /** Returns the function that ends the subscription. */
  subscribe(listener: (response: BaseResponse) => void): () => void;
  /** Files of the vault or folder whose name contains the text, for a link in the row. */
  suggestFiles(rowId: string, text: string): Promise<readonly LinkValue[]>;
  /** The names of the properties in the notes. Different spellings of the same property are separate names. */
  propertyNames(): Promise<readonly string[]>;
}
