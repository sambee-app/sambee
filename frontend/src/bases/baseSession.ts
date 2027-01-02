import { findEntry, type RawValue, sameRawValue, toRawValue, UnsavedProperties } from "./baseEdits";
import { type ArrangedView, BaseEvaluation, type ViewRows } from "./baseEvaluation";
import { namedViews, viewIds } from "./baseProperties";
import { CheckPause } from "./checkPause";
import { BaseFileError, parseBase } from "./engine/format/file";
import type { Base, BaseView } from "./engine/query/base";
import { checkView } from "./engine/query/check";
import { LinkResolver } from "./linkResolver";
import type { NoteRecord } from "./noteCache";
import { type FileSuggestion, isInScope, parentFolder, pathInScope, suggestFiles } from "./noteFiles";
import type { NoteScope } from "./noteIndex";
import type { NoteIndexState } from "./noteIndexState";
import { type FileFacts, isNotePath } from "./noteScan";
import {
  type BaseProblem,
  type BaseQuery,
  type BaseRequest,
  type BaseResponse,
  type BaseResult,
  type BaseStatus,
  type CellChange,
  type CellId,
  type IncompleteNote,
  splitPropertyId,
} from "./protocol";
import { type CellValue, cellValuesEqual } from "./values";

const MAX_LISTED_NOTES = 200;
/** During the first reading, the results come early. A pause leaves most of the time for the notes. */
const EARLY_RESULTS_PAUSE_MS = 1_000;
const EARLY_RESULTS_PAUSE_FACTOR = 4;

/** What the page must write into a note. `undefined` is a missing property. */
export interface PropertySave {
  value: RawValue;
  /** The value before this edit, as the source of the edit knew it. The note must still contain it. */
  previous: RawValue;
  /** Another program changed the value, but the table did not show it yet. */
  outdated: boolean;
  /** The edit that this one reverses. */
  undoOf?: number;
}

type Edit = Extract<BaseRequest, { type: "edit-cell" | "undo-cell" }>;

export type BaseSessionRequest =
  | Extract<BaseRequest, { type: "query" | "edit-cell" | "undo-cell" }>
  | ({ type: "discard-cell" } & CellId)
  /** The user changed the base, but did not save it. The table asks for the results itself. */
  | { type: "show-draft"; text: string }
  /** The note contains `value` now. Before the write, it contained `replaced`. */
  | ({ type: "cell-written"; requestIds: readonly number[]; value: RawValue; replaced: RawValue } & CellId);

type CellChanged = Extract<BaseResponse, { type: "cell-changed" }>;

export type BaseSessionResponse =
  | Exclude<BaseResponse, CellChanged>
  /** `save` is missing if there is nothing to write. */
  | (CellChanged & { save?: PropertySave })
  /** The expression that runs now, or `null` at the end. If it never ends, the page stops the worker. */
  | { type: "evaluating"; expression: string | null };

/** An unsaved cell value from an earlier worker. */
export interface UnsavedCell extends CellId {
  value: RawValue;
}

interface BaseSessionOptions {
  /** Different for each session of the page, also after a restart of the worker. */
  id: number;
  /** Path of the base in the connection. */
  path: string;
  locale: string;
  send: (response: BaseSessionResponse) => void;
  now?: () => number;
}

interface Notes {
  scope: string;
  files: ReadonlyMap<string, FileFacts>;
  records: ReadonlyMap<string, NoteRecord>;
  resolver: LinkResolver;
}

interface ViewData extends ViewRows {
  viewId: string;
  /** The settings that the rows depend on. */
  rowSettings: unknown;
  /** The rows are out of date as soon as the session uses another evaluation. */
  evaluation: BaseEvaluation;
  revision: string;
}

/** The result that the table has. */
interface ShownResult {
  query: BaseQuery;
  data: ViewData;
  arranged: ArrangedView;
}

/** What an edit changed in the note. */
interface PropertyChange {
  value: RawValue;
  previous: RawValue;
}

const isEditedProperty = (id: string): boolean => splitPropertyId(id).source === "note";
const isUpdating = ({ phase }: NoteIndexState): boolean => phase === "waiting" || phase === "listing" || phase === "reading";
const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/** One open base in the worker. It answers queries from the notes in memory, and it never reads or writes files. */
export class BaseSession {
  private base: Base | null = null;
  /** The notes of the index. They change during an update. */
  private current: NoteScope | null = null;
  private notes: Notes | null = null;
  private state: NoteIndexState | null = null;
  private evaluation: BaseEvaluation | null = null;
  private data: ViewData | null = null;
  private shown: ShownResult | null = null;
  private query: BaseQuery | null = null;
  private lastRevision = 0;
  private sentBase = "";
  private text: string | null = null;
  private evaluating = false;
  /** False until the notes of the scope were read one time. Until then, the results come early. */
  private complete = false;
  private earlyResults = { end: Number.NEGATIVE_INFINITY, duration: 0 };
  private readonly checkPause = new CheckPause();
  private readonly unsaved = new UnsavedProperties();
  /** By request ID. */
  private readonly history = new Map<number, PropertyChange>();
  private readonly now: () => number;

  constructor(private readonly options: BaseSessionOptions) {
    this.now = options.now ?? Date.now;
  }

  /** Takes the text of the base file. The notes stay, because another program can also change only the base. */
  setText(text: string): void {
    if (this.takeText(text)) this.refreshResults();
  }

  /** Returns false if there is nothing new to show. */
  private takeText(text: string): boolean {
    if (this.text === text && this.base) return false;
    this.text = text;
    const before = this.base;
    try {
      this.base = parseBase(text);
    } catch (error) {
      if (!(error instanceof BaseFileError)) throw error;
      this.base = null;
      this.sentBase = "";
      this.fail({ kind: "invalid", problem: error.problem, line: error.line, setting: error.setting });
      return false;
    }
    // The values of the notes do not depend on the views. So a new sort order does not have to calculate them again.
    if (!before || !sameJson({ ...before, views: [] }, { ...this.base, views: [] })) this.evaluation = null;
    this.sendBase();
    return true;
  }

  /** Values that the page did not save yet, after a restart of the worker. */
  restoreUnsaved(cells: readonly UnsavedCell[]): void {
    for (const { rowId, columnId, value } of cells) this.unsaved.set(rowId, splitPropertyId(columnId).name, value);
  }

  /** Gets each step of an update. The results change only at the end, or early if there are no results yet. */
  setNotes(state: NoteIndexState, scope: NoteScope | null): void {
    const wasUpdating = this.state !== null && isUpdating(this.state);
    this.state = state;
    this.current = scope;
    if (!scope) {
      // Also after a problem. Otherwise, the table would wait for the end of the update.
      this.sendStatus(null);
      if (isUpdating(state)) return;
      this.notes = null;
      this.evaluation = null;
      this.shown = null;
      this.sentBase = "";
      if (state.problem) this.fail({ kind: "notes", problem: state.problem, path: state.problemPath });
      return;
    }
    const ended = wasUpdating && !isUpdating(state);
    if (ended) this.checkPause.listed(state.listingMs);
    this.sendStatus(scope);
    const isFirst = this.notes?.scope !== scope.identity.path;
    if (isFirst || ended) this.complete = scope.updatedAt !== null || ended;
    if (isFirst || ended || (!this.complete && this.canShowEarlyResults())) {
      this.takeNotes(scope);
      if (isFirst) this.sendBase();
      this.refreshResults();
    }
  }

  /** The index read a note again after a save. A deleted note is not in the index now. */
  noteRead(path: string): void {
    const scope = this.current;
    if (!scope || !isInScope(path, scope.identity.path)) return;
    const isOwnSave = this.unsaved.has(path);
    this.unsaved.deleteSaved(path);
    this.takeNote(scope, path);
    // The user looks at the table while it saves cells, so the rows must not move.
    if (!isOwnSave) {
      this.refreshResults();
      return;
    }
    const change = this.updateShown();
    this.endEvaluation();
    if (change && (change.rows.length > 0 || change.orderChanged)) this.options.send({ type: "rows-changed", ...change });
  }

  suggestFiles(rowId: string, text: string): readonly FileSuggestion[] {
    return this.notes ? suggestFiles(this.notes.files.keys(), this.notes.scope, text, parentFolder(rowId)) : [];
  }

  /** The names of all note properties. The ones that most notes of the shown view have come first. */
  propertyNames(): readonly string[] {
    const shown = new Set(this.shown?.data.rows.map(({ id }) => id));
    const names = new Map<string, { name: string; shown: number; all: number }>();
    for (const [path, { note }] of this.notes?.records ?? []) {
      if (note?.properties.status !== "valid") continue;
      for (const { name } of note.properties.entries) {
        const key = name.toLowerCase();
        const entry = names.get(key) ?? { name, shown: 0, all: 0 };
        entry.all += 1;
        if (shown.has(path)) entry.shown += 1;
        names.set(key, entry);
      }
    }
    return [...names.values()]
      .sort((left, right) => right.shown - left.shown || right.all - left.all || left.name.localeCompare(right.name))
      .map(({ name }) => name);
  }

  handle(request: BaseSessionRequest): void {
    try {
      switch (request.type) {
        case "query":
          this.runQuery(request);
          break;
        case "edit-cell":
        case "undo-cell":
          this.edit(request);
          break;
        case "discard-cell":
          this.discard(request);
          break;
        case "show-draft":
          this.takeText(request.text);
          break;
        case "cell-written": {
          const { requestIds, rowId, columnId, value, replaced } = request;
          const { name } = splitPropertyId(columnId);
          const first = this.history.get(requestIds[0] ?? 0);
          // Undo must restore the value that was really in the note.
          if (first) first.previous = replaced;
          this.unsaved.markSaved(rowId, name, value, this.indexedValue(rowId, name));
        }
      }
    } finally {
      this.endEvaluation();
    }
  }

  private endEvaluation(): void {
    if (this.evaluating) this.options.send({ type: "evaluating", expression: null });
    this.evaluating = false;
  }

  private fail(problem: BaseProblem, requestId: number | null = null): void {
    this.options.send({ type: "failed", requestId, problem });
  }

  private canShowEarlyResults(): boolean {
    const { end, duration } = this.earlyResults;
    return this.now() - end >= Math.max(EARLY_RESULTS_PAUSE_MS, duration * EARLY_RESULTS_PAUSE_FACTOR);
  }

  /** The index changes its records during an update. A copy keeps the rows of one result consistent. */
  private takeNotes({ identity, files, records }: NoteScope): void {
    const resolver = this.notes?.files === files ? this.notes.resolver : new LinkResolver(relativePaths(files, identity.path));
    this.notes = { scope: identity.path, files, records: new Map(records), resolver };
    this.evaluation = null;
    this.unsaved.deleteReplaced((path, name) => this.indexedValue(path, name));
  }

  /** Takes only one note. During an update, the index can miss other notes that it did not read again yet. */
  private takeNote({ files, records }: NoteScope, path: string): void {
    if (!this.notes) return;
    const { scope, files: knownFiles, records: knownRecords, resolver } = this.notes;
    const newFiles = withEntry(knownFiles, path, files.get(path));
    this.notes = {
      scope,
      files: newFiles,
      records: withEntry(knownRecords, path, records.get(path)),
      resolver: newFiles.has(path) === knownFiles.has(path) ? resolver : new LinkResolver(relativePaths(newFiles, scope)),
    };
    this.evaluation = null;
  }

  private sendBase(): void {
    if (!this.base || !this.notes) return;
    const message = { scope: this.notes.scope, views: namedViews(this.base) };
    const sent = JSON.stringify(message);
    if (sent !== this.sentBase) {
      this.sentBase = sent;
      this.options.send({ type: "base", ...message });
    }
  }

  private findView(viewId: string): BaseView | undefined {
    const views = this.base?.views ?? [];
    return views[viewIds(views).indexOf(viewId)];
  }

  private evaluate(): BaseEvaluation | null {
    const { base, notes, unsaved } = this;
    if (!base || !notes) return null;
    this.evaluation ??= new BaseEvaluation({
      ...notes,
      base,
      unsaved,
      basePath: this.options.path,
      locale: this.options.locale,
      now: this.now(),
      onExpression: (expression) => {
        this.evaluating = true;
        this.options.send({ type: "evaluating", expression });
      },
    });
    return this.evaluation;
  }

  private viewData(evaluation: BaseEvaluation, view: BaseView, viewId: string): ViewData {
    const { data } = this;
    const rowSettings = rowSettingsOf(view);
    if (data?.viewId === viewId && data.evaluation === evaluation && sameJson(data.rowSettings, rowSettings)) return data;
    this.lastRevision += 1;
    const { settings, ...rows } = evaluation.viewRows(view);
    this.data = {
      ...rows,
      rowSettings,
      settings: this.complete ? settings : { ...settings, early: true },
      viewId,
      evaluation,
      revision: `${this.options.id}:${this.lastRevision}`,
    };
    return this.data;
  }

  private runQuery({ requestId, query, revision }: Extract<BaseRequest, { type: "query" }>): void {
    this.query = query;
    const view = this.findView(query.viewId);
    const evaluation = this.evaluate();
    if (!view || !evaluation || !this.base) return;
    const problem = checkView(this.base, view);
    if (problem) {
      this.shown = null;
      this.fail(problem, requestId);
      return;
    }
    const data = this.viewData(evaluation, view, query.viewId);
    const arranged = evaluation.arrange(view, data, query.search);
    this.shown = { query, data, arranged };
    this.options.send({ type: "result", requestId, result: toResult(this.shown, revision !== data.revision) });
  }

  /** Runs the last query with new notes, a new base, or a new time. */
  private refreshResults(): void {
    const { query, shown, base } = this;
    if (!query || !base) return;
    const start = this.now();
    const view = this.findView(query.viewId);
    const evaluation = this.evaluate();
    if (!view || !evaluation) return;
    try {
      const problem = checkView(base, view);
      if (problem) {
        // The table shows only the problem now, so it needs the next result, also if that is the same as the last one.
        this.shown = null;
        this.fail(problem);
        return;
      }
      const data = this.viewData(evaluation, view, query.viewId);
      const arranged = evaluation.arrange(view, data, query.search);
      if (shown && isSameResult(shown, { query, data, arranged })) {
        this.data = { ...data, revision: shown.data.revision };
        this.shown = { query, data: this.data, arranged };
        return;
      }
      this.shown = { query, data, arranged };
      this.options.send({ type: "result", requestId: null, result: toResult(this.shown, true) });
    } finally {
      this.endEvaluation();
      this.earlyResults = { end: this.now(), duration: this.now() - start };
    }
  }

  /** The value of the note in memory. */
  private indexedValue(path: string, name: string): RawValue {
    const properties = this.notes?.records.get(path)?.note?.properties;
    return properties?.status === "valid" ? findEntry(properties.entries, name)?.value : undefined;
  }

  /** The value of the note in memory, or the value that is not saved yet. */
  private currentValue(path: string, name: string): RawValue {
    const unsaved = this.unsaved.find(path, name);
    return unsaved ? unsaved.value : this.indexedValue(path, name);
  }

  private toCell(path: string, name: string, value: RawValue): CellValue {
    return this.evaluate()?.converter.property(name, value, pathInScope(path, this.notes?.scope ?? "")) ?? null;
  }

  private edit(request: Edit): void {
    const { requestId, rowId, columnId } = request;
    const { notes } = this;
    if (!isEditedProperty(columnId)) throw new Error("Only properties of notes can change.");
    if (!notes?.files.has(rowId)) {
      this.options.send({ type: "cell-save-failed", requestIds: [requestId], problem: { kind: "missing" } });
      return;
    }
    const { name } = splitPropertyId(columnId);
    const previous = this.currentValue(rowId, name);
    // After a restart of the worker, the change is not known. Then the values from the table are the best ones.
    const undone = request.type === "undo-cell" ? this.history.get(request.undoOf) : undefined;
    const value = undone ? undone.previous : toRawValue(name, request.value, previous, notes);
    const isExpected =
      // An unsaved value comes from the same user, so it is not a conflict.
      this.unsaved.find(rowId, name) !== undefined ||
      // Another program wrote the same value.
      sameRawValue(value, previous) ||
      (undone ? sameRawValue(undone.value, previous) : cellValuesEqual(request.previous, this.toCell(rowId, name, previous)));
    this.history.set(requestId, { value, previous });
    this.unsaved.set(rowId, name, value);
    this.sendCell(request, requestId, {
      value,
      previous,
      outdated: !isExpected,
      ...(request.type === "undo-cell" && { undoOf: request.undoOf }),
    });
  }

  private discard(request: CellId): void {
    this.unsaved.delete(request.rowId, splitPropertyId(request.columnId).name);
    this.sendCell(request, null);
  }

  private sendCell({ rowId, columnId }: CellId, requestId: number | null, save?: PropertySave): void {
    this.evaluation = null;
    const { name } = splitPropertyId(columnId);
    const value = this.toCell(rowId, name, this.currentValue(rowId, name));
    const change = this.updateShown() ?? { rows: [], groups: null, summaries: {}, orderChanged: false };
    this.options.send({ type: "cell-changed", requestId, rowId, columnId, value, ...change, ...(save && { save }) });
  }

  /**
   * Calculates all values again, but keeps the rows of the table at their positions. A formula can use the values of
   * other notes, so any row can change.
   */
  private updateShown(): CellChange | null {
    const { shown } = this;
    const view = shown && this.findView(shown.query.viewId);
    const evaluation = this.evaluate();
    if (!shown || !view || !evaluation) return null;
    const { query, data: old, arranged: before } = shown;
    const fresh = this.viewData(evaluation, view, query.viewId);
    const after = evaluation.arrange(view, fresh, query.search);

    const { columns } = old.settings;
    const freshRows = new Map(fresh.rows.map((row) => [row.id, row]));
    const removed = old.rows.filter(({ id }) => !freshRows.has(id)).map(({ id }) => id);
    const excluded = evaluation.rowsByPath(removed, columns);
    const rows = old.rows.map((row) => freshRows.get(row.id) ?? excluded.get(row.id) ?? row);
    const changedRows = rows.filter((row, index) => !sameJson(row, old.rows[index]));

    const shownPaths = Array.from(before.order, (index) => rows[index]?.id ?? "");
    const freshPaths = Array.from(after.order, (index) => fresh.rows[index]?.id ?? "");
    let start = 0;
    const groups =
      before.groups?.map(({ id, value, count }) => {
        const members = shownPaths.slice(start, start + count);
        start += count;
        return { id, value, count, summaries: evaluation.summariesByPath(view, columns, members) };
      }) ?? null;
    const summaries = evaluation.summariesByPath(view, columns, shownPaths);
    const withoutSummaries = (result: ArrangedView) => result.groups?.map(({ id, value, count }) => [id, value, count]);
    const orderChanged = !sameJson([freshPaths, withoutSummaries(after)], [shownPaths, withoutSummaries(before)]);

    // If only values changed, the table has the same rows. Then the next query must send only the order.
    const hasSameRows =
      sameJson(fresh.settings, old.settings) &&
      fresh.rows.length === rows.length &&
      fresh.rows.every(({ id }, index) => id === rows[index]?.id);
    if (hasSameRows) this.data = { ...fresh, revision: old.revision };
    this.shown = {
      query,
      data: hasSameRows && this.data ? this.data : { ...old, rows },
      arranged: { ...before, groups, summaries },
    };
    return { rows: changedRows, groups, summaries, orderChanged };
  }

  private sendStatus(scope: NoteScope | null): void {
    const { state } = this;
    if (!state) return;
    this.options.send({ type: "status", status: { ...toStatus(state, scope), checkPause: this.checkPause.value } });
  }
}

function withEntry<Value>(map: ReadonlyMap<string, Value>, key: string, value: Value | undefined): ReadonlyMap<string, Value> {
  const result = new Map(map);
  if (value === undefined) result.delete(key);
  else result.set(key, value);
  return result;
}

function* relativePaths(files: ReadonlyMap<string, unknown>, scope: string): Generator<string> {
  for (const path of files.keys()) yield pathInScope(path, scope);
}

/** All settings that do not only change the order, the groups, the summaries, or the widths of the columns. */
function rowSettingsOf({
  sort: _sort,
  limit: _limit,
  groupBy: _groupBy,
  groupOrder: _groupOrder,
  summaries: _summaries,
  columnSize: _columnSize,
  ...settings
}: BaseView): unknown {
  return settings;
}

function toResult({ query, data, arranged }: ShownResult, withData: boolean): BaseResult {
  const { revision, settings, rows } = data;
  const { total, order, groups, summaries, widths } = arranged;
  return {
    viewId: query.viewId,
    ...(withData && { data: { revision, settings: { ...settings, total }, rows } }),
    order,
    groups,
    summaries,
    widths,
  };
}

function isSameResult(left: ShownResult, right: ShownResult): boolean {
  const parts = ({ query, data, arranged }: ShownResult) => [
    query,
    data.settings,
    data.rows,
    Array.from(arranged.order),
    arranged.groups,
    arranged.summaries,
    arranged.widths,
    arranged.total,
  ];
  return sameJson(parts(left), parts(right));
}

function toStatus(state: NoteIndexState, scope: NoteScope | null): Omit<BaseStatus, "checkPause"> {
  const { phase, read, total, problem, tags } = state;
  const incomplete: IncompleteNote[] = [];
  let readNotes = 0;
  let incompleteCount = 0;
  for (const { path, note, error } of scope?.records.values() ?? []) {
    if (note) readNotes += 1;
    const reason = error ?? (note?.properties.status === "invalid" ? "invalid-properties" : undefined);
    if (reason === undefined) continue;
    incompleteCount += 1;
    if (incomplete.length < MAX_LISTED_NOTES) incomplete.push({ path, reason });
  }
  let noteCount = 0;
  for (const path of scope?.files.keys() ?? []) if (isNotePath(path)) noteCount += 1;
  const skipped = scope?.skipped;
  return {
    update: phase === "waiting" || phase === "listing" || phase === "reading" ? { phase, read, total } : null,
    problem,
    complete: scope !== null && scope.updatedAt !== null,
    updatedAt: scope?.updatedAt ?? null,
    notes: { read: readNotes, total: noteCount },
    incompleteNotes: { items: incomplete, count: incompleteCount },
    deniedFolders: { items: skipped?.deniedFolders ?? [], count: skipped?.deniedFolderCount ?? 0 },
    unsafeNames: skipped?.unsafeNameCount ?? 0,
    tags,
  };
}
