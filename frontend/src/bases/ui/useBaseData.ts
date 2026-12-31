import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import {
  type BaseDataSource,
  type BaseProblem,
  type BaseQuery,
  type BaseResponse,
  type BaseResult,
  type BaseRow,
  type BaseStatus,
  type BaseViewSettings,
  type CellChange,
  type CellId,
  type CellSaveProblem,
  cellKey,
} from "../protocol";
import { type CellValue, cellValuesEqual } from "../values";

export interface LoadedView {
  viewId: string;
  revision: string;
  settings: BaseViewSettings;
  rows: readonly BaseRow[];
  result: BaseResult;
}

interface CellEdit extends CellId {
  requestId: number;
  columnLabel: string;
  value: CellValue;
  previous: CellValue;
}

/** The last edit of a cell, until it is saved. */
export interface UnsavedEdit extends CellId {
  requestId: number;
  columnLabel: string;
  value: CellValue;
  /** Why the last save failed. `null` while the save waits or runs. */
  problem: CellSaveProblem | null;
}

interface BaseDataState {
  base: { scope: string; views: readonly { id: string; name: string }[] } | null;
  status: BaseStatus | null;
  /** The last query. `null` until the base is open for the first time. */
  query: BaseQuery | null;
  /** The table waits for the answer to its last query. */
  loading: boolean;
  /** The table waits for the first answer to a refresh. After this, the status shows the progress. */
  refreshing: boolean;
  /** Without a view, this is the reason. With a view, only the last refresh failed. */
  problem: BaseProblem | null;
  view: LoadedView | null;
  /**
   * Why the shown results are out of date. They wait for the user, because new results can move the rows. The new data
   * is not kept, because each edit would make it out of date again. After `new-columns`, new rows do not have the cells
   * of this table.
   */
  waiting: "new-data" | "new-columns" | "edit" | null;
  /** By cell key. These values stay separate from the rows of the source, so that new data cannot hide them. */
  unsaved: ReadonlyMap<string, UnsavedEdit>;
}

/** Everything that the table needs when the user returns from a note. */
export interface BaseDataMemory {
  query: BaseQuery | null;
  view: LoadedView | null;
  undoStack: readonly CellEdit[];
}

type Action =
  | { type: "response"; response: BaseResponse; hold: boolean }
  | { type: "query"; query: BaseQuery }
  | { type: "refreshing" }
  | { type: "clear-waiting" }
  | { type: "edit"; edit: UnsavedEdit }
  | { type: "retry"; keys: readonly string[] }
  | { type: "discard"; key: string };

function applyResult(view: LoadedView | null, result: BaseResult): LoadedView | null {
  if (result.data) return { viewId: result.viewId, ...result.data, result };
  return view?.viewId === result.viewId ? { ...view, result } : view;
}

function replaceRows(rows: readonly BaseRow[], changed: readonly BaseRow[]): readonly BaseRow[] {
  if (changed.length === 0) return rows;
  const byId = new Map(changed.map((row) => [row.id, row]));
  return rows.map((row) => byId.get(row.id) ?? row);
}

function setCellValue(view: LoadedView, rows: readonly BaseRow[], { rowId, columnId, value }: UnsavedEdit): readonly BaseRow[] {
  const column = view.settings.columns.findIndex(({ id }) => id === columnId);
  const index = column < 0 ? -1 : rows.findIndex(({ id }) => id === rowId);
  const row = rows[index];
  return row ? rows.with(index, { ...row, cells: row.cells.with(column, value) }) : rows;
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

/** New values, for example of formulas. The rows stay at their positions. */
function applyChange(state: BaseDataState, { rows, groups, summaries, orderChanged }: CellChange): BaseDataState {
  const { view, waiting, loading } = state;
  if (!view || waiting === "new-columns") return state;
  const changed = { ...view, rows: replaceRows(view.rows, rows) };
  // The next result contains the groups. Until then, these groups can belong to another order.
  if (loading || waiting === "new-data") return { ...state, view: changed };
  return {
    ...state,
    // Undo can restore the order. Then there is nothing to update.
    waiting: orderChanged ? "edit" : null,
    view: { ...changed, result: { ...view.result, groups, summaries } },
  };
}

const visibleRowIds = ({ order }: BaseResult, rows: readonly BaseRow[]) => Array.from(order, (index) => rows[index]?.id);

/** True if no row and no group moves. */
function hasSamePlaces(view: LoadedView, result: BaseResult, rows: readonly BaseRow[]): boolean {
  const before = visibleRowIds(view.result, view.rows);
  const after = visibleRowIds(result, rows);
  const groups = view.result.groups ?? [];
  const newGroups = result.groups ?? [];
  return (
    before.length === after.length &&
    before.every((id, index) => id === after[index]) &&
    groups.length === newGroups.length &&
    groups.every(({ id, count }, index) => id === newGroups[index]?.id && count === newGroups[index]?.count)
  );
}

/** The user works in the table, so new results must not move its rows. */
function holdResult(state: BaseDataState, view: LoadedView, result: BaseResult): BaseDataState {
  const { data } = result;
  const { columns, early } = view.settings;
  if (
    data &&
    !(data.settings.columns.length === columns.length && columns.every(({ id }, index) => id === data.settings.columns[index]?.id))
  ) {
    return { ...state, loading: false, waiting: "new-columns" };
  }
  const held: BaseDataState = { ...state, loading: false, waiting: "new-data" };
  if (!data || !early) return held;
  // During the first reading, many cells are empty because Sambee did not read their notes. They get their values now.
  if (hasSamePlaces(view, result, data.rows)) return { ...held, problem: null, waiting: null, view: applyResult(view, result) };
  const settings = { ...view.settings, early: data.settings.early ?? false };
  return { ...held, view: { ...view, settings, rows: replaceRows(view.rows, data.rows) } };
}

function finishSave(state: BaseDataState, requestIds: readonly number[], problem: CellSaveProblem | null): BaseDataState {
  const unsaved = new Map(state.unsaved);
  let { view } = state;
  for (const [key, edit] of state.unsaved) {
    // If the user changed the cell again, the newer edit still waits.
    if (!requestIds.includes(edit.requestId)) continue;
    if (problem) {
      unsaved.set(key, { ...edit, problem });
    } else {
      unsaved.delete(key);
      if (view) view = { ...view, rows: setCellValue(view, view.rows, edit) };
    }
  }
  return { ...state, view, unsaved };
}

/** Saves continue during a refresh. */
const isEditResponse = ({ type }: BaseResponse): boolean =>
  type === "cell-changed" || type === "rows-changed" || type === "cell-saved" || type === "cell-save-failed";

function reduceResponse(previous: BaseDataState, { response, hold }: Extract<Action, { type: "response" }>): BaseDataState {
  const state = previous.refreshing && !isEditResponse(response) ? { ...previous, refreshing: false } : previous;
  switch (response.type) {
    case "base":
      return { ...state, base: response };
    case "status":
      return { ...state, status: response.status };
    case "failed": {
      const { problem } = response;
      // A base that cannot be read again now still has its last results.
      const view = problem.kind === "file" ? state.view : null;
      return { ...state, loading: false, problem, view, waiting: view ? state.waiting : null };
    }
    case "result":
      if (response.requestId === null && hold && state.view) return holdResult(state, state.view, response.result);
      return { ...state, loading: false, problem: null, waiting: null, view: applyResult(state.view, response.result) };
    case "cell-changed":
      return applyChange({ ...state, unsaved: withStoredValue(state.unsaved, response) }, response);
    case "rows-changed":
      return applyChange(state, response);
    case "cell-saved":
      return finishSave(state, response.requestIds, null);
    case "cell-save-failed":
      return finishSave(state, response.requestIds, response.problem);
  }
}

function reduce(state: BaseDataState, action: Action): BaseDataState {
  switch (action.type) {
    case "response":
      return reduceResponse(state, action);
    case "query":
      return { ...state, query: action.query, loading: true, problem: null };
    case "refreshing":
      // Without rows, the user must see that something happens.
      return { ...state, loading: state.view === null, refreshing: true, problem: null };
    case "clear-waiting":
      return { ...state, waiting: null };
    case "edit":
      return { ...state, unsaved: new Map(state.unsaved).set(cellKey(action.edit.rowId, action.edit.columnId), action.edit) };
    case "retry": {
      const unsaved = new Map(state.unsaved);
      for (const key of action.keys) {
        const edit = unsaved.get(key);
        if (edit) unsaved.set(key, { ...edit, problem: null });
      }
      return { ...state, unsaved };
    }
    case "discard": {
      const unsaved = new Map(state.unsaved);
      unsaved.delete(action.key);
      return { ...state, unsaved };
    }
  }
}

/** The source keeps the edits by number, also while the table is not visible. So a new table must not use a number again. */
let lastRequestId = 0;
const nextRequestId = (): number => {
  lastRequestId += 1;
  return lastRequestId;
};

interface BaseDataOptions {
  source: BaseDataSource;
  /** The state of the same base before the user opened a note. */
  memory: BaseDataMemory | null;
  onCellSaved: (columnLabel: string) => void;
}

export type UndoResult =
  | ({ status: "undone"; columnLabel: string } & CellId)
  /** The current view does not show the column of the last edit. */
  | { status: "hidden-column"; columnLabel: string };

/** Keeps the data of the open base. The table shows the last result until the next one is ready. */
export function useBaseData({ source, memory, onCellSaved }: BaseDataOptions) {
  const [state, dispatch] = useReducer(
    reduce,
    memory,
    (known): BaseDataState => ({
      base: null,
      status: null,
      query: known?.query ?? null,
      loading: true,
      refreshing: false,
      problem: null,
      view: known?.view ?? null,
      waiting: null,
      unsaved: new Map(),
    })
  );
  const latestQuery = useRef(0);
  const query = useRef<BaseQuery | null>(memory?.query ?? null);
  /** After this, new data must not move the rows. */
  const userWorksInTable = useRef(false);
  /** Column labels of the edits that are not in a note yet, by request ID. */
  const unsavedLabels = useRef(new Map<number, string>());
  const undoStack = useRef<CellEdit[]>([...(memory?.undoStack ?? [])]);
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
      latestQuery.current = nextRequestId();
      dispatch({ type: "query", query: next });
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
    dispatch({ type: "refreshing" });
    source.post({ type: "open" });
  }, [source]);

  useEffect(() => {
    const unsubscribe = source.subscribe((response) => {
      if (response.type === "result") {
        const isOutdated =
          response.requestId === null ? response.result.viewId !== query.current?.viewId : response.requestId !== latestQuery.current;
        if (isOutdated) return;
      }
      if (response.type === "failed" && response.requestId !== null && response.requestId !== latestQuery.current) return;
      if (response.type === "cell-changed") {
        // Undo compares the note with the value that the source stored.
        const edit = undoStack.current.find(({ requestId }) => requestId === response.requestId);
        if (edit) edit.value = response.value;
      }
      if (response.type === "cell-saved") {
        const label = unsavedLabels.current.get(response.requestIds.at(-1) ?? 0);
        for (const id of response.requestIds) unsavedLabels.current.delete(id);
        if (label) savedCallback.current(label);
      }
      dispatch({ type: "response", response, hold: userWorksInTable.current });
      if (response.type !== "base") return;
      // The view can be gone after a change of the base file.
      const current = response.views.some(({ id }) => id === query.current?.viewId) ? query.current : null;
      const [first] = response.views;
      if (current) runQuery(current);
      else if (first) {
        const { search = "", hiddenColumns = [] } = query.current ?? {};
        runQuery({ viewId: first.id, sort: null, search, hiddenColumns });
      }
    });
    openBase();
    return unsubscribe;
  }, [source, runQuery, openBase]);

  const sendEdit = (edit: Omit<UnsavedEdit, "problem">) => {
    unsavedLabels.current.set(edit.requestId, edit.columnLabel);
    dispatch({ type: "edit", edit: { ...edit, problem: null } });
  };

  return {
    ...state,
    rows,
    runQuery,
    /** For the return from a note. If the user left with unsaved edits, the notes do not contain them. */
    remember: (): BaseDataMemory => ({
      query: query.current,
      view: shownView.current,
      undoStack: undoStack.current.filter(({ requestId }) => !unsavedLabels.current.has(requestId)),
    }),
    markUserWork: () => {
      userWorksInTable.current = true;
    },
    showWaiting: () => {
      if (query.current) runQuery(query.current);
      dispatch({ type: "clear-waiting" });
    },
    refresh: () => {
      if (!state.base) {
        // Nothing is open yet. The source can be stuck, so a new request to it can wait forever.
        source.restart();
        openBase();
        return;
      }
      dispatch({ type: "refreshing" });
      source.post({ type: "refresh" });
    },
    rebuild: () => {
      dispatch({ type: "refreshing" });
      source.post({ type: "rebuild" });
    },
    /** `previous` is the value at the start of the edit. The row can have a newer one now, which the user did not see. */
    editCell: (rowId: string, columnId: string, value: CellValue, previous: CellValue) => {
      const columnLabel = view?.settings.columns.find(({ id }) => id === columnId)?.label;
      if (columnLabel === undefined) return;
      if (cellValuesEqual(previous, value)) {
        // The same value again is a new attempt to save it.
        if (unsaved.get(cellKey(rowId, columnId))?.problem) retry([{ rowId, columnId }], false);
        return;
      }
      const edit = { requestId: nextRequestId(), rowId, columnId };
      sendEdit({ ...edit, columnLabel, value });
      undoStack.current.push({ ...edit, columnLabel, value, previous });
      source.post({ type: "edit-cell", ...edit, value, previous });
    },
    undoEdit: (): UndoResult | null => {
      const last = undoStack.current.at(-1);
      if (!last || !view) return null;
      const { rowId, columnId, columnLabel, value, previous } = last;
      if (!view.settings.columns.some(({ id }) => id === columnId)) return { status: "hidden-column", columnLabel };
      undoStack.current.pop();
      const requestId = nextRequestId();
      sendEdit({ requestId, rowId, columnId, columnLabel, value: previous });
      source.post({ type: "undo-cell", requestId, undoOf: last.requestId, rowId, columnId, value: previous, previous: value });
      return { status: "undone", rowId, columnId, columnLabel };
    },
    retry,
    discard: ({ rowId, columnId }: CellId) => {
      dispatch({ type: "discard", key: cellKey(rowId, columnId) });
      // The note never got these values, so there is nothing to undo.
      undoStack.current = undoStack.current.filter(
        (edit) => edit.rowId !== rowId || edit.columnId !== columnId || !unsavedLabels.current.has(edit.requestId)
      );
      source.post({ type: "discard-cell", rowId, columnId });
    },
  };

  /** `replace` also overwrites a value that another program wrote. */
  function retry(cells: readonly CellId[], replace: boolean): void {
    dispatch({ type: "retry", keys: cells.map(({ rowId, columnId }) => cellKey(rowId, columnId)) });
    for (const { rowId, columnId } of cells) source.post({ type: "retry-cell", rowId, columnId, replace });
  }
}
