import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { AUTOMATIC_CHECK } from "../checkPause";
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
import { useAutomaticCheck } from "./useAutomaticCheck";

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
  /** An automatic check for changes runs. The user sees it only if it reads notes. */
  checking: boolean;
  /** Without a view, this is the reason. With a view, only the last refresh failed. */
  problem: BaseProblem | null;
  view: LoadedView | null;
  /**
   * New results that the table does not show yet. Their data is not kept, because each edit would make it out of date
   * again. After `new-columns`, new rows do not have the cells of this table. `early` results come from the first reading,
   * and more of them follow.
   */
  waiting: "new-data" | "new-columns" | "early" | null;
  /** The user changed a cell, and thus its row must move or disappear. This waits for the user. */
  editMovesRows: boolean;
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
  /** `hold`: no row and no column can move now. `userWorks`: the same, but only during the first reading. */
  | { type: "response"; response: BaseResponse; hold: boolean; userWorks: boolean }
  | { type: "query"; query: BaseQuery }
  | { type: "refreshing" }
  | { type: "checking" }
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
  if (!view) return state;
  const changed = waiting === "new-columns" ? view : { ...view, rows: replaceRows(view.rows, rows) };
  // The next result contains the groups. Until then, these groups can belong to another order.
  if (loading) return { ...state, view: changed };
  if (waiting) return { ...state, view: changed, editMovesRows: state.editMovesRows || orderChanged };
  return {
    ...state,
    // Undo can restore the order. Then there is nothing to update.
    editMovesRows: orderChanged,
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

const showResult = (state: BaseDataState, result: BaseResult): BaseDataState => ({
  ...state,
  loading: false,
  problem: null,
  waiting: null,
  editMovesRows: false,
  view: applyResult(state.view, result),
});

/** New results must not move the rows now. */
function holdResult(state: BaseDataState, view: LoadedView, result: BaseResult): BaseDataState {
  const { data } = result;
  const held: BaseDataState = { ...state, loading: false, waiting: "new-data" };
  if (!data) return held;
  const { columns } = view.settings;
  const newColumns = data.settings.columns;
  if (newColumns.length !== columns.length || columns.some(({ id }, index) => id !== newColumns[index]?.id)) {
    return { ...held, waiting: "new-columns" };
  }
  if (hasSamePlaces(view, result, data.rows)) return showResult(state, result);
  if (!view.settings.early) return held;
  // During the first reading, many cells are empty because Sambee did not read their notes. They get their values now.
  const early = data.settings.early ?? false;
  const filled = { ...view, settings: { ...view.settings, early }, rows: replaceRows(view.rows, data.rows) };
  return { ...held, waiting: early ? "early" : "new-data", view: filled };
}

/** An automatic check stays invisible until it reads notes, or until it ends. */
function takeStatus(state: BaseDataState, status: BaseStatus): BaseDataState {
  const { checking, problem } = state;
  if (!checking) return { ...state, status };
  if (status.update) return state.status?.complete && status.update.phase !== "reading" ? state : { ...state, status };
  // The check starts with the base file, so Sambee can read this file again.
  return { ...state, status, checking: false, problem: problem?.kind === "file" ? null : problem };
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

function reduceResponse(previous: BaseDataState, { response, hold, userWorks }: Extract<Action, { type: "response" }>): BaseDataState {
  const state = previous.refreshing && !isEditResponse(response) ? { ...previous, refreshing: false } : previous;
  switch (response.type) {
    case "base":
      return { ...state, base: response, waiting: hold && state.view ? "new-columns" : state.waiting };
    case "status":
      return takeStatus(state, response.status);
    case "failed": {
      const { problem } = response;
      // A base that cannot be read again now still has its last results.
      const failed: BaseDataState = { ...state, loading: false, checking: false, problem };
      return problem.kind === "file" ? failed : { ...failed, view: null, waiting: null, editMovesRows: false };
    }
    case "result": {
      const { requestId, result } = response;
      const isHeld = hold || state.editMovesRows || (userWorks && result.data?.settings.early);
      return requestId === null && isHeld && state.view ? holdResult(state, state.view, result) : showResult(state, result);
    }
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
      return { ...state, loading: state.view === null, refreshing: true, checking: false, problem: null };
    case "checking":
      return { ...state, checking: true };
    case "clear-waiting":
      return { ...state, waiting: null, editMovesRows: false };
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

/** After these problems, the base must open again. If the user does not change it, the same problem can come back. */
const isWorkerProblem = (problem: BaseProblem | null): boolean =>
  problem?.kind === "slow" || problem?.kind === "stopped" || problem?.kind === "not-started";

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
  /** The user uses something that belongs to one row or cell, for example a menu. */
  holdRows: boolean;
  onCellSaved: (columnLabel: string) => void;
}

export type UndoResult =
  | ({ status: "undone"; columnLabel: string } & CellId)
  /** The current view does not show the column of the last edit. */
  | { status: "hidden-column"; columnLabel: string };

/**
 * Keeps the data of the open base. The table shows the last result until the next one is ready. Results that the user did
 * not ask for, for example after a change by another program, appear as soon as they do not disturb the user.
 */
export function useBaseData({ source, memory, holdRows, onCellSaved }: BaseDataOptions) {
  const [state, dispatch] = useReducer(
    reduce,
    memory,
    (known): BaseDataState => ({
      base: null,
      status: null,
      query: known?.query ?? null,
      loading: true,
      refreshing: false,
      checking: false,
      problem: null,
      view: known?.view ?? null,
      waiting: null,
      editMovesRows: false,
      unsaved: new Map(),
    })
  );
  const latestQuery = useRef(0);
  const query = useRef<BaseQuery | null>(memory?.query ?? null);
  /** After this, early results must not move the rows. They come often, and they are not complete. */
  const userWorksInTable = useRef(false);
  /** Column labels of the edits that are not in a note yet, by request ID. */
  const unsavedLabels = useRef(new Map<number, string>());
  const undoStack = useRef<CellEdit[]>([...(memory?.undoStack ?? [])]);
  const shownView = useRef<LoadedView | null>(null);
  shownView.current = state.view;
  const savedCallback = useRef(onCellSaved);
  savedCallback.current = onCellSaved;
  const { base, view, unsaved, waiting, editMovesRows } = state;
  // The source can answer an edit later than the table gets other results. Only the answer tells if the row must move.
  const isSaving = useMemo(() => [...unsaved.values()].some(({ problem }) => problem === null), [unsaved]);
  const hold = holdRows || isSaving;
  const latestHold = useRef(hold);
  latestHold.current = hold;
  const views = useRef<readonly { id: string }[]>([]);
  /** The last known position of the current view. */
  const viewIndex = useRef(0);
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

  /**
   * Asks for the current view again. If a change of the base removed the current view, the view at its position takes its
   * place, because this can be the same view with a new name.
   */
  const runLatestQuery = useCallback(() => {
    if (query.current && views.current.some(({ id }) => id === query.current?.viewId)) return runQuery(query.current);
    const next = views.current[Math.min(viewIndex.current, views.current.length - 1)];
    if (!next) return;
    const { search = "", hiddenColumns = [] } = query.current ?? {};
    runQuery({ viewId: next.id, sort: null, search, hiddenColumns });
  }, [runQuery]);

  const showWaiting = useCallback(() => {
    runLatestQuery();
    dispatch({ type: "clear-waiting" });
  }, [runLatestQuery]);

  const canShowWaiting = (waiting === "new-data" || waiting === "new-columns") && !hold && !editMovesRows;
  useEffect(() => {
    if (canShowWaiting) showWaiting();
  }, [canShowWaiting, showWaiting]);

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
      const isHeld = latestHold.current && shownView.current !== null;
      dispatch({ type: "response", response, hold: isHeld, userWorks: userWorksInTable.current });
      if (response.type !== "base") return;
      const index = views.current.findIndex(({ id }) => id === query.current?.viewId);
      if (index >= 0) viewIndex.current = index;
      views.current = response.views;
      if (!isHeld) runLatestQuery();
    });
    openBase();
    return unsubscribe;
  }, [source, runLatestQuery, openBase]);

  const sendEdit = (edit: Omit<UnsavedEdit, "problem">) => {
    unsavedLabels.current.set(edit.requestId, edit.columnLabel);
    dispatch({ type: "edit", edit: { ...edit, problem: null } });
  };

  const { status, problem } = state;
  const checkPause = status?.checkPause ?? null;
  const hasFailed = problem !== null || (status !== null && status.problem !== null);
  useAutomaticCheck({
    paused: hold || waiting !== null || editMovesRows || base === null || isWorkerProblem(problem),
    running: state.loading || state.refreshing || state.checking || (status !== null && status.update !== null),
    pause: hasFailed && checkPause !== null ? Math.max(checkPause, AUTOMATIC_CHECK.PAUSE_AFTER_FAILURE_MS) : checkPause,
    check: () => {
      dispatch({ type: "checking" });
      source.post({ type: "check" });
    },
  });

  return {
    ...state,
    rows,
    /** The user decides when the new results replace the shown ones. */
    needsUpdate: editMovesRows || waiting === "early",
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
    showWaiting,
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
