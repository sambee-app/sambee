import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { getCurrentRegionalLocale } from "../../i18n";
import {
  type BaseDataSource,
  type BaseQuery,
  type BaseResponse,
  type BaseResult,
  type BaseRow,
  type BaseViewSettings,
  cellKey,
} from "../protocol";
import { type CellValue, cellValuesEqual } from "../values";

export interface LoadedView {
  viewId: string;
  revision: number;
  settings: BaseViewSettings;
  rows: readonly BaseRow[];
  result: BaseResult;
}

interface CellEdit {
  rowId: string;
  columnId: string;
  previous: CellValue;
}

/** The last edit of a cell, until it is saved. */
interface UnsavedEdit {
  requestId: number;
  rowId: string;
  columnId: string;
  columnLabel: string;
  value: CellValue;
  failed: boolean;
}

interface BaseDataState {
  base: { scope: string; views: readonly { id: string; name: string }[] } | null;
  progress: { read: number; total: number } | null;
  loading: boolean;
  failed: boolean;
  view: LoadedView | null;
  /**
   * Why the shown results are out of date. They wait for the user, because new results can move the rows. The new data
   * is not kept, because each edit would make it out of date again.
   */
  waiting: "new-data" | "edit" | null;
  /** By cell key. These values stay separate from the rows of the source, so that new data cannot hide them. */
  unsaved: ReadonlyMap<string, UnsavedEdit>;
}

const INITIAL_STATE: BaseDataState = {
  base: null,
  progress: null,
  loading: true,
  failed: false,
  view: null,
  waiting: null,
  unsaved: new Map(),
};

type Action =
  | { type: "response"; response: BaseResponse; hold: boolean }
  | { type: "loading" }
  | { type: "clear-waiting" }
  | { type: "edit"; edit: UnsavedEdit };

function applyResult(view: LoadedView | null, result: BaseResult): LoadedView | null {
  if (result.data) return { viewId: result.viewId, ...result.data, result };
  return view?.viewId === result.viewId ? { ...view, result } : view;
}

function replaceRow(rows: readonly BaseRow[], rowId: string, change: (row: BaseRow) => BaseRow): readonly BaseRow[] {
  const index = rows.findIndex((row) => row.id === rowId);
  const row = rows[index];
  return row ? rows.with(index, change(row)) : rows;
}

function setCellValue(view: LoadedView, rows: readonly BaseRow[], { rowId, columnId, value }: UnsavedEdit): readonly BaseRow[] {
  const column = view.settings.columns.findIndex(({ id }) => id === columnId);
  return column < 0 ? rows : replaceRow(rows, rowId, (row) => ({ ...row, cells: row.cells.with(column, value) }));
}

/** The save writes the value of the source, so the table must show the same value after the save. */
function withStoredValue(
  unsaved: BaseDataState["unsaved"],
  { requestId, value }: Extract<BaseResponse, { type: "cell-changed" }>
): BaseDataState["unsaved"] {
  for (const [key, edit] of unsaved) {
    if (edit.requestId === requestId) return new Map(unsaved).set(key, { ...edit, value });
  }
  return unsaved;
}

function finishSave(state: BaseDataState, requestIds: readonly number[], failed: boolean): BaseDataState {
  const unsaved = new Map(state.unsaved);
  let { view } = state;
  for (const [key, edit] of state.unsaved) {
    // If the user changed the cell again, the newer edit still waits.
    if (!requestIds.includes(edit.requestId)) continue;
    if (failed) {
      unsaved.set(key, { ...edit, failed });
    } else {
      unsaved.delete(key);
      if (view) view = { ...view, rows: setCellValue(view, view.rows, edit) };
    }
  }
  return { ...state, view, unsaved };
}

function reduceResponse(state: BaseDataState, { response, hold }: Extract<Action, { type: "response" }>): BaseDataState {
  switch (response.type) {
    case "base":
      return { ...state, base: response };
    case "failed":
      return { ...state, progress: null, loading: false, failed: true };
    case "progress":
      return { ...state, progress: response };
    case "result":
      if (response.requestId === null && hold) return { ...state, progress: null, loading: false, waiting: "new-data" };
      return { ...state, progress: null, loading: false, waiting: null, view: applyResult(state.view, response.result) };
    case "cell-changed": {
      const { view, waiting, loading } = state;
      const unsaved = withStoredValue(state.unsaved, response);
      // The answer belongs to data that the table does not show yet.
      if (!view || waiting === "new-data") return { ...state, unsaved };
      const changed = { ...view, rows: replaceRow(view.rows, response.row.id, () => response.row) };
      // The next result contains the groups. Until then, these groups can belong to another order.
      if (loading) return { ...state, unsaved, view: changed };
      return {
        ...state,
        unsaved,
        // Undo can restore the order. Then there is nothing to update.
        waiting: response.orderChanged ? "edit" : null,
        view: { ...changed, result: { ...view.result, groups: response.groups, summaries: response.summaries } },
      };
    }
    case "cell-saved":
      return finishSave(state, response.requestIds, false);
    case "cell-save-failed":
      return finishSave(state, response.requestIds, true);
  }
}

function reduce(state: BaseDataState, action: Action): BaseDataState {
  switch (action.type) {
    case "response":
      return reduceResponse(state, action);
    case "loading":
      return { ...state, loading: true, failed: false };
    case "clear-waiting":
      return { ...state, waiting: null };
    case "edit":
      return { ...state, unsaved: new Map(state.unsaved).set(cellKey(action.edit.rowId, action.edit.columnId), action.edit) };
  }
}

interface BaseDataOptions {
  source: BaseDataSource;
  onCellSaved: (columnLabel: string) => void;
}

/** Keeps the data of the open base. The table shows the last result until the next one is ready. */
export function useBaseData({ source, onCellSaved }: BaseDataOptions) {
  const [state, dispatch] = useReducer(reduce, INITIAL_STATE);
  const requestId = useRef(0);
  const latestQuery = useRef(0);
  const query = useRef<BaseQuery | null>(null);
  /** After this, new data must not move the rows. */
  const userWorksInTable = useRef(false);
  const editedLabels = useRef(new Map<number, string>());
  const undoStack = useRef<CellEdit[]>([]);
  const shownView = useRef<LoadedView | null>(null);
  shownView.current = state.view;
  const savedCallback = useRef(onCellSaved);
  savedCallback.current = onCellSaved;
  const { view, unsaved } = state;
  const rows = useMemo(
    () => (view ? [...unsaved.values()].reduce((current, edit) => setCellValue(view, current, edit), view.rows) : []),
    [view, unsaved]
  );

  const runQuery = useCallback(
    (next: BaseQuery) => {
      query.current = next;
      latestQuery.current = requestId.current += 1;
      dispatch({ type: "loading" });
      const shown = shownView.current;
      source.post({
        type: "query",
        requestId: latestQuery.current,
        query: next,
        revision: shown?.viewId === next.viewId ? shown.revision : null,
      });
    },
    [source]
  );

  const openBase = useCallback(() => {
    dispatch({ type: "loading" });
    source.post({ type: "open", locale: getCurrentRegionalLocale() });
  }, [source]);

  useEffect(() => {
    const unsubscribe = source.subscribe((response) => {
      if (response.type === "result") {
        const isOutdated =
          response.requestId === null ? response.result.viewId !== query.current?.viewId : response.requestId !== latestQuery.current;
        if (isOutdated) return;
      }
      if (response.type === "cell-saved" || response.type === "cell-save-failed") {
        const label = editedLabels.current.get(response.requestIds[0] ?? 0);
        for (const id of response.requestIds) editedLabels.current.delete(id);
        if (label && response.type === "cell-saved") savedCallback.current(label);
      }
      dispatch({ type: "response", response, hold: userWorksInTable.current });
      if (response.type === "base" && response.views[0]) runQuery({ viewId: response.views[0].id, sort: null, search: "" });
    });
    openBase();
    return unsubscribe;
  }, [source, runQuery, openBase]);

  const sendEdit = (rowId: string, column: number, columnId: string, value: CellValue): CellEdit | null => {
    const row = rows.find(({ id }) => id === rowId);
    const previous = row?.cells[column] ?? null;
    if (!row) return null;
    const isSame = cellValuesEqual(previous, value);
    // The same value again is a new attempt to save it.
    if (isSame && !unsaved.get(cellKey(rowId, columnId))?.failed) return null;
    requestId.current += 1;
    const edit = { requestId: requestId.current, rowId, columnId, value };
    const columnLabel = view?.settings.columns[column]?.label ?? columnId;
    editedLabels.current.set(edit.requestId, columnLabel);
    dispatch({ type: "edit", edit: { ...edit, columnLabel, failed: false } });
    source.post({ type: "edit-cell", ...edit });
    if (isSame) return null;
    return { rowId, columnId, previous };
  };

  return {
    ...state,
    rows,
    runQuery,
    markUserWork: () => {
      userWorksInTable.current = true;
    },
    showWaiting: () => {
      if (query.current) runQuery(query.current);
      dispatch({ type: "clear-waiting" });
    },
    refresh: () => {
      if (!state.view) {
        // Nothing is open yet. The source can be stuck, so a new request to it can wait forever.
        source.restart();
        openBase();
        return;
      }
      dispatch({ type: "loading" });
      source.post({ type: "refresh" });
    },
    editCell: (rowId: string, column: number, columnId: string, value: CellValue) => {
      const sent = sendEdit(rowId, column, columnId, value);
      if (sent) undoStack.current.push(sent);
    },
    undoEdit: (): string | null => {
      const last = undoStack.current.at(-1);
      const column = state.view?.settings.columns.findIndex(({ id }) => id === last?.columnId) ?? -1;
      if (!last || column < 0) return null;
      undoStack.current.pop();
      sendEdit(last.rowId, column, last.columnId, last.previous);
      return last.rowId;
    },
  };
}
