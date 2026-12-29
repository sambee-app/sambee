import { useCallback, useEffect, useReducer, useRef } from "react";
import { getCurrentRegionalLocale } from "../../i18n";
import type { BaseDataSource, BaseQuery, BaseResponse, BaseResult, BaseRow, BaseViewSettings } from "../protocol";
import { type CellValue, cellValuesEqual } from "../values";
import { cellKey } from "./BaseTable";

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

interface BaseDataState {
  base: { scope: string; views: readonly { id: string; name: string }[] } | null;
  progress: { read: number; total: number } | null;
  loading: boolean;
  failed: boolean;
  view: LoadedView | null;
  /** New data that waits, because the user works in the table. */
  waiting: BaseResult | "query" | null;
  savingCells: ReadonlySet<string>;
}

const INITIAL_STATE: BaseDataState = {
  base: null,
  progress: null,
  loading: true,
  failed: false,
  view: null,
  waiting: null,
  savingCells: new Set(),
};

type Action =
  | { type: "response"; response: BaseResponse; hold: boolean; savedCell: string | null }
  | { type: "loading" }
  | { type: "apply-waiting" }
  | { type: "edit"; rowId: string; column: number; columnId: string; value: CellValue };

function applyResult(view: LoadedView | null, result: BaseResult): LoadedView | null {
  if (result.data) return { viewId: result.viewId, ...result.data, result };
  return view?.viewId === result.viewId ? { ...view, result } : view;
}

function replaceRow(rows: readonly BaseRow[], rowId: string, change: (row: BaseRow) => BaseRow): readonly BaseRow[] {
  const index = rows.findIndex((row) => row.id === rowId);
  const row = rows[index];
  return row ? rows.with(index, change(row)) : rows;
}

/** Another cell of the same row can still wait for its save. Keep the value that the user entered there. */
function mergeSavedRow(view: LoadedView, saved: BaseRow, savingCells: ReadonlySet<string>): readonly BaseRow[] {
  return replaceRow(view.rows, saved.id, (current) => ({
    ...saved,
    cells: saved.cells.map((cell, index) =>
      savingCells.has(cellKey(saved.id, view.settings.columns[index]?.id ?? "")) ? (current.cells[index] ?? null) : cell
    ),
  }));
}

function reduceResponse(state: BaseDataState, { response, hold, savedCell }: Extract<Action, { type: "response" }>): BaseDataState {
  switch (response.type) {
    case "base":
      return { ...state, base: response };
    case "failed":
      return { ...state, progress: null, loading: false, failed: true };
    case "progress":
      return { ...state, progress: response };
    case "result":
      if (response.requestId === null && hold) return { ...state, progress: null, loading: false, waiting: response.result };
      return { ...state, progress: null, loading: false, waiting: null, view: applyResult(state.view, response.result) };
    case "cell-saved": {
      const { view } = state;
      const savingCells = new Set([...state.savingCells].filter((key) => key !== savedCell));
      if (!view) return { ...state, savingCells };
      return {
        ...state,
        savingCells,
        waiting: state.waiting ?? (response.orderChanged ? "query" : null),
        view: {
          ...view,
          rows: mergeSavedRow(view, response.row, savingCells),
          result: { ...view.result, groups: response.groups, summaries: response.summaries },
        },
      };
    }
  }
}

function reduce(state: BaseDataState, action: Action): BaseDataState {
  switch (action.type) {
    case "response":
      return reduceResponse(state, action);
    case "loading":
      return { ...state, loading: true, failed: false };
    case "apply-waiting":
      return state.waiting && state.waiting !== "query"
        ? { ...state, waiting: null, view: applyResult(state.view, state.waiting) }
        : { ...state, waiting: null };
    case "edit":
      if (!state.view) return state;
      return {
        ...state,
        savingCells: new Set(state.savingCells).add(cellKey(action.rowId, action.columnId)),
        view: {
          ...state.view,
          rows: replaceRow(state.view.rows, action.rowId, (row) => ({ ...row, cells: row.cells.with(action.column, action.value) })),
        },
      };
  }
}

interface BaseDataOptions {
  source: BaseDataSource;
  onCellSaved: (columnId: string) => void;
}

/** Keeps the data of the open base. The table shows the last result until the next one is ready. */
export function useBaseData({ source, onCellSaved }: BaseDataOptions) {
  const [state, dispatch] = useReducer(reduce, INITIAL_STATE);
  const requestId = useRef(0);
  const latestQuery = useRef(0);
  const query = useRef<BaseQuery | null>(null);
  /** After this, new data must not move the rows. */
  const userWorksInTable = useRef(false);
  const edits = useRef(new Map<number, CellEdit>());
  const undoStack = useRef<CellEdit[]>([]);
  const shownView = useRef<LoadedView | null>(null);
  shownView.current = state.view;
  const savedCallback = useRef(onCellSaved);
  savedCallback.current = onCellSaved;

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
      let savedCell: string | null = null;
      if (response.type === "cell-saved") {
        const edit = edits.current.get(response.requestId);
        edits.current.delete(response.requestId);
        if (edit) {
          savedCell = cellKey(edit.rowId, edit.columnId);
          savedCallback.current(edit.columnId);
        }
      }
      dispatch({ type: "response", response, hold: userWorksInTable.current, savedCell });
      if (response.type === "base" && response.views[0]) runQuery({ viewId: response.views[0].id, sort: null, search: "" });
    });
    openBase();
    return unsubscribe;
  }, [source, runQuery, openBase]);

  const sendEdit = (edit: Omit<CellEdit, "previous">, column: number, value: CellValue): CellEdit | null => {
    const row = state.view?.rows.find(({ id }) => id === edit.rowId);
    const previous = row?.cells[column] ?? null;
    if (!row || cellValuesEqual(previous, value)) return null;
    const sent = { ...edit, previous };
    requestId.current += 1;
    edits.current.set(requestId.current, sent);
    dispatch({ type: "edit", ...edit, column, value });
    source.post({ type: "edit-cell", requestId: requestId.current, ...edit, value });
    return sent;
  };

  return {
    ...state,
    runQuery,
    markUserWork: () => {
      userWorksInTable.current = true;
    },
    showWaiting: () => {
      if (state.waiting === "query" && query.current) runQuery(query.current);
      dispatch({ type: "apply-waiting" });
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
      const sent = sendEdit({ rowId, columnId }, column, value);
      if (sent) undoStack.current.push(sent);
    },
    undoEdit: (): string | null => {
      const last = undoStack.current.at(-1);
      const column = state.view?.settings.columns.findIndex(({ id }) => id === last?.columnId) ?? -1;
      if (!last || column < 0) return null;
      undoStack.current.pop();
      sendEdit(last, column, last.previous);
      return last.rowId;
    },
  };
}
