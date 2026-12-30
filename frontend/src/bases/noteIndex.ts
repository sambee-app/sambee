import type { NoteCache, NoteRecord, ScopeIdentity } from "./noteCache";
import { findLinkedFiles, parentFolder, suggestFiles } from "./noteFiles";
import type { LinkedFiles, NoteIndexQueries, NoteLocation } from "./noteIndexProtocol";
import { EMPTY_NOTE_INDEX, type NoteIndexProblem, type NoteIndexState } from "./noteIndexState";
import {
  type FileFacts,
  isNotePath,
  listNotes,
  NOTE_SCAN_LIMITS,
  type NoteListEnd,
  NoteScanError,
  type NoteSource,
  readNotes,
} from "./noteScan";
import { parseNote } from "./notes/noteParser";
import { TagCounter } from "./tagSuggestions";

const MAX_INDEXES_IN_MEMORY = 3;
const MILLISECONDS = 1_000;

/** Why the result of a listing is not complete. */
const LIST_PROBLEMS: Readonly<Record<NoteListEnd, NoteIndexProblem | null>> = {
  complete: null,
  partial: "connection",
  no_vault: "no-vault",
  entry_limit: "too-many-files",
  note_limit: "too-many-notes",
  time_limit: "time-limit",
  access_denied: "access-denied",
  not_found: "not-found",
  // The next request tells if the session ended or if the connection is gone.
  access_lost: "connection",
  source_failure: "connection",
  platform_unsupported: "platform-unsupported",
};

const sameFacts = (left: FileFacts, right: FileFacts): boolean => left.size === right.size && left.modified === right.modified;

/** These notes stay unreadable until they change. After other errors, the next update tries again. */
const isRetried = ({ error }: NoteRecord): boolean => error !== undefined && error !== "too_large" && error !== "not_utf8";

/** Runs the requests of one connection one after another, as the server does. An urgent request goes first. */
class RequestQueue {
  private readonly waiting: (() => Promise<void>)[] = [];
  private running = false;

  run<Result>(task: () => Promise<Result>, { urgent = false } = {}): Promise<Result> {
    return new Promise((resolve, reject) => {
      const job = () => task().then(resolve, reject);
      if (urgent) this.waiting.unshift(job);
      else this.waiting.push(job);
      void this.next();
    });
  }

  private async next(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (let job = this.waiting.shift(); job; job = this.waiting.shift()) await job();
    this.running = false;
  }
}

/** The notes and files of one vault or folder in memory. */
class ScopeIndex {
  readonly records = new Map<string, NoteRecord>();
  readonly watchers = new Set<number>();
  readonly tags = new TagCounter();
  files: ReadonlyMap<string, FileFacts> = new Map();
  storedId: number | null = null;
  /** The list of files is from this session and complete. */
  filesCurrent = false;
  /** The last update of this session was complete. */
  current = false;
  updating = false;
  state: NoteIndexState = EMPTY_NOTE_INDEX;

  constructor(readonly identity: ScopeIdentity) {}

  covers(account: string, connectionId: string, path: string): boolean {
    const { identity } = this;
    return (
      identity.account === account &&
      identity.connectionId === connectionId &&
      (identity.path === "" || path.startsWith(`${identity.path}/`))
    );
  }

  set(record: NoteRecord): void {
    this.remove(record.path);
    this.records.set(record.path, record);
    if (record.note) this.tags.add(record.note.tags);
  }

  remove(path: string): void {
    const previous = this.records.get(path);
    if (previous?.note) this.tags.remove(previous.note.tags);
    this.records.delete(path);
  }
}

interface NoteIndexOptions {
  account: string;
  cache: NoteCache;
  createSource: (connectionId: string) => NoteSource;
  onState: (watchId: number, state: NoteIndexState) => void;
  onError: (message: string, error: unknown) => void;
  now?: () => number;
}

/** Keeps the notes of vaults in memory and on disk, and reads only what changed. It runs in a worker. */
export class NoteIndex {
  private readonly indexes: ScopeIndex[] = [];
  private readonly watched = new Map<number, NoteLocation>();
  private readonly queues = new Map<string, RequestQueue>();
  private readonly stop = new AbortController();
  /** Two requests for the same new vault must not start two updates. */
  private discovery: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly options: NoteIndexOptions) {
    this.now = options.now ?? Date.now;
  }

  dispose(): void {
    this.stop.abort();
  }

  /** Sends the known tags, and starts one update if this session has no complete result yet. */
  async watch(watchId: number, location: NoteLocation): Promise<void> {
    this.watched.set(watchId, location);
    const started = this.discovery.then(() => this.discover(watchId, location));
    this.discovery = started.then(
      ({ found }) => found,
      () => undefined
    );
    await (await started).finished;
  }

  unwatch(watchId: number): void {
    this.watched.delete(watchId);
    for (const index of this.indexes) index.watchers.delete(watchId);
  }

  /** Reads one note again after a save in Sambee, before the next notes of a running update. */
  async noteSaved({ connectionId, path }: NoteLocation): Promise<void> {
    if (!isNotePath(path)) return;
    const { account } = this.options;
    if (!this.findIndex(connectionId, path)) {
      const stored = await this.options.cache.findScope(account, connectionId, path);
      if (stored) await this.load({ account, connectionId, path: stored.path }, stored.vault, { touch: false });
    }
    const indexes = this.indexes.filter((index) => index.covers(account, connectionId, path));
    if (indexes.length === 0) return;
    try {
      await this.queue(connectionId).run(() => this.readInto(indexes, connectionId, [path]), { urgent: true });
    } catch (error) {
      // The next update finds the change, because the modified time is different.
      this.options.onError("A saved note was not read again. The next update corrects it.", error);
    }
    for (const index of indexes) this.publish(index, {}, { tags: true });
  }

  async findKnown({
    connectionId,
    path,
    target,
    candidates,
  }: NoteIndexQueries["find-known"]["request"]): Promise<NoteIndexQueries["find-known"]["answer"]> {
    const known = await this.knownIndex(connectionId, path);
    if (!known) return null;
    const exact = candidates.find((candidate) => known.files.has(candidate));
    if (exact) return [exact];
    const paths = target === null ? [] : findLinkedFiles(known.files.keys(), known.identity.path, target);
    return paths.length > 0 ? paths : null;
  }

  async findLinked({ connectionId, path, target, missing }: NoteIndexQueries["find-linked"]["request"]): Promise<LinkedFiles> {
    const known = missing === undefined ? await this.knownIndex(connectionId, path) : null;
    if (known) {
      const paths = findLinkedFiles(known.files.keys(), known.identity.path, target);
      if (paths.length > 0) return { status: "found", paths };
      if (known.filesCurrent) return { status: "none", vault: true };
    }
    let index: ScopeIndex | null;
    let problem: NoteIndexProblem | null;
    try {
      ({ index, problem } = await this.queue(connectionId).run(() => this.list(connectionId, path)));
    } catch (error) {
      if (!(error instanceof NoteScanError)) throw error;
      if (error.failure === "access-lost") await this.forgetConnection(connectionId);
      return { status: "failed", problem: error.failure };
    }
    if (problem === "no-vault") return { status: "none", vault: false };
    const paths = index ? findLinkedFiles(index.files.keys(), index.identity.path, target) : [];
    if (paths.length > 0) return { status: "found", paths };
    return problem ? { status: "failed", problem } : { status: "none", vault: true };
  }

  async suggestFiles({
    connectionId,
    path,
    text,
  }: NoteIndexQueries["suggest-files"]["request"]): Promise<NoteIndexQueries["suggest-files"]["answer"]> {
    const index = await this.knownIndex(connectionId, path);
    return index && index.files.size > 0 ? suggestFiles(index.files.keys(), index.identity.path, text, parentFolder(path)) : null;
  }

  private queue(connectionId: string): RequestQueue {
    let queue = this.queues.get(connectionId);
    if (!queue) {
      queue = new RequestQueue();
      this.queues.set(connectionId, queue);
    }
    return queue;
  }

  /** The smallest vault or folder in memory that contains the file. */
  private findIndex(connectionId: string, path: string): ScopeIndex | undefined {
    return this.indexes
      .filter((index) => index.covers(this.options.account, connectionId, path))
      .sort((left, right) => right.identity.path.length - left.identity.path.length)[0];
  }

  private async knownIndex(connectionId: string, path: string): Promise<ScopeIndex | null> {
    const known = this.findIndex(connectionId, path);
    if (known) return known;
    const { account, cache } = this.options;
    const stored = await cache.findScope(account, connectionId, path);
    return stored ? this.load({ account, connectionId, path: stored.path }, stored.vault, { touch: false }) : null;
  }

  private publish(index: ScopeIndex, change: Partial<NoteIndexState>, { tags = false } = {}): void {
    index.state = { ...index.state, ...change, ...(tags ? { tags: index.tags.list() } : {}) };
    for (const watchId of index.watchers) this.options.onState(watchId, index.state);
  }

  private publishTo(watchId: number, state: NoteIndexState): void {
    if (this.watched.has(watchId)) this.options.onState(watchId, state);
  }

  /** `finished` ends with the update. The next request can start before that, as soon as the vault is known. */
  private async discover(
    watchId: number,
    { connectionId, path }: NoteLocation
  ): Promise<{ found: ScopeIndex | null; finished: Promise<void> }> {
    if (!this.watched.has(watchId)) return { found: null, finished: Promise.resolve() };
    const known = this.findIndex(connectionId, path);
    if (known && (known.updating || known.current)) {
      known.watchers.add(watchId);
      this.publish(known, {});
      return { found: known, finished: Promise.resolve() };
    }
    return new Promise((resolve) => {
      const finished = this.update(watchId, connectionId, path, (index) => resolve({ found: index, finished })).finally(() =>
        resolve({ found: null, finished: Promise.resolve() })
      );
    });
  }

  private async update(watchId: number, connectionId: string, path: string, onFound: (index: ScopeIndex) => void): Promise<void> {
    const known = this.findIndex(connectionId, path);
    this.publishTo(watchId, { ...(known?.state ?? EMPTY_NOTE_INDEX), phase: "listing", problem: null });
    const deadline = this.now() + NOTE_SCAN_LIMITS.update_seconds * MILLISECONDS;
    let index: ScopeIndex | null = null;
    let problem: NoteIndexProblem | null;
    try {
      const listed = await this.queue(connectionId).run(() =>
        this.list(connectionId, path, (found) => {
          index = found;
          found.updating = true;
          if (this.watched.has(watchId)) found.watchers.add(watchId);
          this.publish(found, { phase: "listing", read: 0, total: 0, problem: null }, { tags: true });
          onFound(found);
        })
      );
      index = listed.index;
      problem = listed.problem;
      if (index) problem = (await this.readChanges(index, deadline)) ?? problem;
    } catch (error) {
      if (this.stop.signal.aborted) return;
      problem = error instanceof NoteScanError ? error.failure : "connection";
      if (!(error instanceof NoteScanError)) this.options.onError("Reading the notes of a vault failed.", error);
      if (problem === "access-lost") {
        await this.forgetConnection(connectionId);
        index = null;
      }
    }
    // Without an answer from the server, the stored notes are still useful.
    const fallback = problem === "connection" || problem === "companion-unavailable" ? await this.knownIndex(connectionId, path) : null;
    const result: ScopeIndex | null = index ?? fallback;
    if (!result) {
      this.publishTo(watchId, { ...EMPTY_NOTE_INDEX, phase: "ready", problem });
      return;
    }
    if (this.watched.has(watchId)) result.watchers.add(watchId);
    result.updating = false;
    result.current = problem === null;
    this.publish(result, { phase: "ready", problem }, { tags: true });
  }

  /** Lists all files of the vault around `path`. It reads no notes. */
  private async list(
    connectionId: string,
    path: string,
    onFound?: (index: ScopeIndex) => void
  ): Promise<{ index: ScopeIndex | null; problem: NoteIndexProblem | null }> {
    const { account, cache } = this.options;
    const files = new Map<string, FileFacts>();
    let index: ScopeIndex | null = null;
    for await (const record of listNotes(this.options.createSource(connectionId), path, { requireVault: true, signal: this.stop.signal })) {
      if (record.type === "scope") {
        index = await this.load({ account, connectionId, path: record.path }, record.vault, { touch: true });
        onFound?.(index);
      } else if (record.type === "files") {
        for (const [file, facts] of record.files) files.set(file, facts);
      } else if (record.type === "end") {
        const problem = LIST_PROBLEMS[record.reason];
        if (index) {
          const deletedNotes = problem ? [] : Array.from(index.records.keys()).filter((note) => !files.has(note));
          // An incomplete listing removes nothing.
          index.files = problem ? new Map([...index.files, ...files]) : files;
          index.filesCurrent = problem === null;
          for (const note of deletedNotes) index.remove(note);
          if (index.storedId !== null) await cache.saveFiles(index.storedId, index.files, { deletedNotes, complete: false });
        }
        return { index, problem };
      }
    }
    return { index, problem: "connection" };
  }

  /** Reads the new and changed notes. Returns the reason if it did not read all of them. */
  private async readChanges(index: ScopeIndex, deadline: number): Promise<NoteIndexProblem | null> {
    const changed = Array.from(index.files)
      .filter(([path, facts]) => {
        const known = index.records.get(path);
        return isNotePath(path) && (!known || !sameFacts(known, facts) || isRetried(known));
      })
      .map(([path]) => path);
    const { connectionId } = index.identity;
    for (let position = 0; position < changed.length; position += NOTE_SCAN_LIMITS.read_notes) {
      this.publish(index, { phase: "reading", read: position, total: changed.length }, { tags: position > 0 });
      if (this.now() >= deadline) return "time-limit";
      const paths = changed.slice(position, position + NOTE_SCAN_LIMITS.read_notes);
      const complete = await this.queue(connectionId).run(() => this.readInto([index], connectionId, paths));
      if (!complete) return "connection";
    }
    if (index.storedId !== null && index.filesCurrent) {
      await this.options.cache.saveFiles(index.storedId, index.files, { deletedNotes: [], complete: true });
    }
    return null;
  }

  /** Reads notes, and stores only their properties, tags, and links. The text is not kept. */
  private async readInto(indexes: readonly ScopeIndex[], connectionId: string, paths: readonly string[]): Promise<boolean> {
    const records: NoteRecord[] = [];
    let complete = false;
    try {
      for await (const record of readNotes(this.options.createSource(connectionId), paths, { signal: this.stop.signal })) {
        if (record.type === "note") records.push({ path: record.path, ...record.facts, note: parseNote(record.text) });
        else if (record.type === "end") complete = record.complete;
        else if (record.type === "note_error" && record.error !== "not_found") {
          const facts = indexes[0]?.files.get(record.path) ?? { size: null, created: null, modified: null };
          records.push({ path: record.path, ...facts, error: record.error });
        }
      }
    } finally {
      // After an error, keep the notes that arrived. The next update continues from there.
      for (const index of indexes) {
        const newFacts = new Map<string, FileFacts>();
        for (const record of records) {
          index.set(record);
          const { path, size, created, modified } = record;
          const listed = index.files.get(path);
          if (!listed || !sameFacts(listed, record)) newFacts.set(path, { size, created, modified });
        }
        // The list can contain many files, so copy it only if a note changed after the listing.
        if (newFacts.size > 0) index.files = new Map([...index.files, ...newFacts]);
        if (index.storedId !== null) await this.options.cache.saveNotes(index.storedId, records);
      }
    }
    return complete;
  }

  private async load(identity: ScopeIdentity, vault: boolean, { touch }: { touch: boolean }): Promise<ScopeIndex> {
    const { cache } = this.options;
    const known = this.indexes.find(
      (index) => index.identity.connectionId === identity.connectionId && index.identity.path === identity.path
    );
    if (known) {
      if (touch) known.storedId = await cache.touch(identity, vault, this.now());
      return known;
    }
    const index = new ScopeIndex(identity);
    const cached = await cache.load(identity);
    if (cached) {
      index.storedId = cached.scope.id;
      index.files = cached.files;
      for (const { path, size, created, modified, note, error } of cached.notes) {
        index.set({ path, size, created, modified, note, error });
      }
    }
    if (touch) index.storedId = await cache.touch(identity, vault, this.now());
    index.state = { ...EMPTY_NOTE_INDEX, tags: index.tags.list() };
    this.indexes.push(index);
    // Keep the vaults that a page uses now.
    const unused = this.indexes.findIndex((other) => other !== index && !other.updating && other.watchers.size === 0);
    if (this.indexes.length > MAX_INDEXES_IN_MEMORY && unused >= 0) this.indexes.splice(unused, 1);
    return index;
  }

  private async forgetConnection(connectionId: string): Promise<void> {
    const { account, cache } = this.options;
    for (const index of this.indexes.filter((candidate) => candidate.identity.connectionId === connectionId)) {
      this.indexes.splice(this.indexes.indexOf(index), 1);
    }
    await cache.deleteConnection(account, connectionId);
  }
}
