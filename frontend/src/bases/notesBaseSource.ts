import { getCurrentRegionalLocale } from "../i18n";
import { type ContentProviderRegistry, readViewerText } from "../pages/FileBrowser/contentProviders";
import { logger } from "../services/logger";
import { classifyFileFailure } from "../utils/apiErrors";
import type { BaseSessionResponse } from "./baseSession";
import { type CellNotSaved, type CellSaved, CellSaves } from "./cellSaves";
import type { LinkValue } from "./links";
import { type BaseListener, noteIndexClient } from "./noteIndexClient";
import type { NoteLocation, NoteUpdate } from "./noteIndexProtocol";
import { toCellValue } from "./notes/properties";
import { type BaseDataSource, type BaseProblem, type BaseRequest, type BaseResponse, splitPropertyId } from "./protocol";
import { createPropertyWriter, type WriteProperty } from "./writeNoteProperty";

const LOG_COMPONENT = "bases";

type BaseMessage = Extract<BaseResponse, { type: "base" }>;
type StatusMessage = Extract<BaseResponse, { type: "status" }>;
type WorkerResponse = Parameters<BaseListener["onResponse"]>[0];
type CellChanged = Extract<BaseSessionResponse, { type: "cell-changed" }>;
type CellEdit = Extract<BaseRequest, { type: "edit-cell" | "undo-cell" }>;

function toFileProblem(error: unknown, path: string): BaseProblem {
  const { kind } = classifyFileFailure(error, path);
  if (kind === "missing" || kind === "not_file") return { kind: "file", reason: "missing" };
  return { kind: "file", reason: kind === "access_denied" ? "access-denied" : "connection" };
}

/**
 * The data of a `.base` file. The worker runs the queries, and this class reads the base and saves the cells. It also
 * works while no table is visible, so that the user can read a note and return to the same table.
 */
export class NotesBaseSource implements BaseDataSource {
  private readonly listeners = new Set<(response: BaseResponse) => void>();
  private readonly saves: CellSaves;
  private baseId: number | null = null;
  private loading: AbortController | null = null;
  private base: BaseMessage | null = null;
  private status: StatusMessage | null = null;
  /** The text that the table shows. */
  private text: string | null = null;
  /** The user changes the base now, so `text` is not in the file yet. */
  private isDraft = false;
  /** Edits by request ID. The worker did not answer them yet, so their saves do not exist yet. */
  private readonly unanswered = new Map<number, CellEdit>();
  private readonly waitingForAnswer: (() => void)[] = [];
  private disposed = false;

  constructor(
    private readonly location: NoteLocation,
    private readonly registry: ContentProviderRegistry,
    write: WriteProperty = createPropertyWriter(location.connectionId, registry)
  ) {
    this.saves = new CellSaves({
      write,
      onSaved: (saved) => this.cellSaved(saved),
      onFailed: (failed) => this.cellNotSaved(failed),
    });
  }

  /** Edits that need a decision of the user. Without the worker, an edit cannot become a save. */
  get failedEdits(): number {
    return this.saves.failed.length + (this.base ? 0 : this.unanswered.size);
  }

  get hasUnsavedCells(): boolean {
    return this.saves.unsaved.length > 0 || this.unanswered.size > 0;
  }

  /** Ends when no save waits or runs. */
  async savesSettled(): Promise<void> {
    while (this.saves.isRunning || (this.base && this.unanswered.size > 0)) {
      if (this.saves.isRunning) await this.saves.settled();
      else await new Promise<void>((resolve) => this.waitingForAnswer.push(resolve));
    }
  }

  /** Gives up all edits that need a decision of the user. */
  discardFailedEdits(): void {
    for (const { rowId, columnId } of this.saves.failed) this.post({ type: "discard-cell", rowId, columnId });
    if (!this.base) this.unanswered.clear();
  }

  subscribe(listener: (response: BaseResponse) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  post(request: BaseRequest): void {
    switch (request.type) {
      case "open":
        // The table can be visible again. Then it gets the known data immediately, and the changes of the last minutes later.
        if (this.base) this.publish(this.base);
        if (this.base && this.status) this.publish(this.status);
        return void this.load(this.isUpdatedByUser ? "none" : "changed");
      case "check":
      case "refresh":
        return void this.load("changed");
      case "rebuild":
        return void this.load("all");
      case "retry-cell":
        this.saves.retry(request, request);
        return;
      case "discard-cell":
        this.saves.discard(request);
        this.postToWorker(request);
        return;
      case "query":
        // The worker can be gone, for example after an expression that took too long. Then the base opens again, and the
        // table repeats its query.
        if (this.baseId === null) return void this.load("changed");
        this.postToWorker(request);
        return;
      default:
        this.unanswered.set(request.requestId, request);
        // Until the base is open, the edit waits.
        if (this.base) this.postToWorker(request);
    }
  }

  /** Shows a base that is not saved yet. Until `endDraft`, the file is not read. */
  showDraft(text: string): void {
    this.isDraft = true;
    this.showText(text);
  }

  /** `saved` is the content of the file. */
  endDraft(saved: string): void {
    this.isDraft = false;
    this.showText(saved);
  }

  /** The names of the properties in the notes, with the most common ones first. */
  async propertyNames(): Promise<readonly string[]> {
    if (this.baseId === null) return [];
    return (await noteIndexClient.query("base-property-names", { baseId: this.baseId })) ?? [];
  }

  restart(): void {
    this.close();
    noteIndexClient.restartIfSilent();
  }

  async suggestFiles(rowId: string, text: string): Promise<readonly LinkValue[]> {
    if (this.baseId === null) return [];
    const files = await noteIndexClient.query("suggest-base-files", { baseId: this.baseId, rowId, text });
    return files?.map(({ path, name }) => ({ type: "link", text: name, target: path })) ?? [];
  }

  /** Stops the update of the notes. Saves that run now still end. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.close();
  }

  private publish(response: BaseResponse): void {
    for (const listener of this.listeners) listener(response);
  }

  private postToWorker(request: Parameters<typeof noteIndexClient.postToBase>[1]): void {
    if (this.baseId !== null) noteIndexClient.postToBase(this.baseId, request);
  }

  private close(): void {
    this.loading?.abort();
    this.loading = null;
    if (this.baseId !== null) noteIndexClient.closeBase(this.baseId);
    this.forgetWorker();
  }

  /** The next request opens the base again. It then repeats the edits that have no answer. */
  private stopped(problem: BaseProblem): void {
    this.forgetWorker();
    this.publish({ type: "failed", requestId: null, problem });
  }

  private forgetWorker(): void {
    this.baseId = null;
    this.base = null;
    this.status = null;
    this.stopWaiting();
  }

  private stopWaiting(): void {
    for (const resolve of this.waitingForAnswer.splice(0)) resolve();
  }

  private answered(requestIds: readonly number[]): void {
    for (const requestId of requestIds) this.unanswered.delete(requestId);
    this.stopWaiting();
  }

  /** Listing the files is slow, so only the user starts it. After an error, a new try is necessary. */
  private get isUpdatedByUser(): boolean {
    const status = this.base && this.status?.status;
    return status ? status.checkPause === null && status.problem === null : false;
  }

  private showText(text: string): void {
    if (this.text === text) return;
    this.text = text;
    if (this.baseId !== null) this.openBase(this.baseId, text, "none");
  }

  private openBase(baseId: number, text: string, update: NoteUpdate): void {
    const { unsaved } = this.saves;
    noteIndexClient.openBase(baseId, { ...this.location, text, locale: getCurrentRegionalLocale(), update, unsaved });
  }

  /** Reads the base file, because another program or the user can change it, and then updates the notes. */
  private async load(update: NoteUpdate): Promise<void> {
    const { connectionId, path } = this.location;
    this.loading?.abort();
    const loading = new AbortController();
    this.loading = loading;
    const { signal } = loading;
    const before = this.text;
    let text = before;
    if (!this.isDraft) {
      try {
        ({ text } = await readViewerText(connectionId, path, { signal }, this.registry));
      } catch (error) {
        if (signal.aborted) return;
        logger.warn("A base could not be read.", { error }, LOG_COMPONENT);
        this.publish({ type: "failed", requestId: null, problem: toFileProblem(error, path) });
        return;
      }
      if (signal.aborted || this.disposed) return;
      // The user changed or saved the base in the meantime, so this text is newer than the one from the file.
      if (this.text !== before) ({ text } = this);
    }
    this.text = text;
    this.baseId ??= noteIndexClient.addBase({
      onResponse: (response) => this.receive(response),
      onStopped: (problem) => this.stopped(problem),
    });
    this.openBase(this.baseId, text ?? "", update);
  }

  private receive(response: WorkerResponse): void {
    if (response.type === "cell-changed") {
      this.receiveCell(response);
      return;
    }
    if (response.type === "failed" && response.problem.kind === "stopped") {
      // The worker runs, but an error stopped its work for this base. It never answers the request with the error.
      if (this.baseId !== null) noteIndexClient.closeBase(this.baseId);
      this.stopped(response.problem);
      return;
    }
    if (response.type === "status") this.status = response;
    else if (response.type === "cell-save-failed") this.answered(response.requestIds);
    const isOpened = response.type === "base" && this.base === null;
    if (response.type === "base") this.base = response;
    this.publish(response);
    if (isOpened) for (const edit of this.unanswered.values()) this.postToWorker(edit);
  }

  private receiveCell({ save, ...response }: CellChanged): void {
    this.publish(response);
    const { requestId, rowId, columnId } = response;
    if (requestId === null) return;
    if (save) this.saves.add({ ...save, requestId, rowId, columnId, name: splitPropertyId(columnId).name });
    this.answered([requestId]);
  }

  private cellSaved({ requestIds, rowId, columnId, value, replaced }: CellSaved): void {
    this.publish({ type: "cell-saved", requestIds });
    this.postToWorker({ type: "cell-written", requestIds, rowId, columnId, value, replaced });
    this.readNoteAgain(rowId);
  }

  private cellNotSaved({ requestIds, rowId, name, problem }: CellNotSaved): void {
    if (problem.kind === "changed") {
      this.publish({
        type: "cell-save-failed",
        requestIds,
        problem: { kind: "changed", value: toCellValue(name, problem.value) },
      });
      // The table needs the new value if the user gives up the edit.
      this.readNoteAgain(rowId);
      return;
    }
    this.publish({ type: "cell-save-failed", requestIds, problem });
  }

  private readNoteAgain(path: string): void {
    noteIndexClient.noteChanged({ connectionId: this.location.connectionId, path });
  }
}
