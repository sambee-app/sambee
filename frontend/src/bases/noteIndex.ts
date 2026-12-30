import type { NoteCache, NoteRecord, ScopeIdentity } from "./noteCache";
import { findLinkedFiles, isInHiddenFolder, parentFolder, pathInScope, suggestFiles } from "./noteFiles";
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
/** Questions about links that arrive together, for example for all images of a document, share one listing. */
export const LIST_REUSE_MS = 5 * MILLISECONDS;
/** Other programs add and rename files. Suggestions request a new list in the background if the last one is older. */
export const SUGGESTION_LIST_MAX_AGE_MS = 60 * MILLISECONDS;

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

interface Listing {
  index: ScopeIndex | null;
  problem: NoteIndexProblem | null;
}

/** The notes and files of one vault or folder in memory. */
class ScopeIndex {
  readonly records = new Map<string, NoteRecord>();
  readonly watchers = new Set<number>();
  readonly tags = new TagCounter();
  files: ReadonlyMap<string, FileFacts> = new Map();
  storedId: number | null = null;
  /** The end of the last listing in this session, and why it was not complete. */
  listed: { at: number; problem: NoteIndexProblem | null } | null = null;
  /** The last update of this session was complete. */
  current = false;
  updating = false;
  state: NoteIndexState = EMPTY_NOTE_INDEX;

  constructor(readonly identity: ScopeIdentity) {}

  wasListedAfter(time: number): boolean {
    return this.listed !== null && this.listed.at >= time;
  }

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
  /** Requests for the same vault share one index, also while it loads. */
  private readonly loading = new Map<string, Promise<ScopeIndex>>();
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
    // A listing skips hidden folders, for example the trash of a vault.
    const indexes = this.indexes.filter(
      (index) => index.covers(account, connectionId, path) && !isInHiddenFolder(pathInScope(path, index.identity.path))
    );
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
    const paths = target === null ? [] : findLinkedFiles(known.files.keys(), known.identity.path, target);
    // A path from the root of the vault goes before the folder of the document, as in Obsidian.
    if (paths.length === 1) return paths;
    const exact = candidates.find((candidate) => known.files.has(candidate));
    if (exact) return [exact];
    return paths.length > 0 ? paths : null;
  }

  async findLinked({ connectionId, path, target, missing }: NoteIndexQueries["find-linked"]["request"]): Promise<LinkedFiles> {
    const known = missing === undefined ? await this.knownIndex(connectionId, path) : null;
    const knownPaths = known ? findLinkedFiles(known.files.keys(), known.identity.path, target) : [];
    if (knownPaths.length > 0) return { status: "found", paths: knownPaths };
    // Another program can create or move files at any time, so an old list cannot prove that a file does not exist.
    const { index, problem } = await this.listAgain(connectionId, path, { maximumAge: LIST_REUSE_MS, missing });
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
    if (!index) return null;
    if (!index.updating && !index.wasListedAfter(this.now() - SUGGESTION_LIST_MAX_AGE_MS)) {
      // Suggestions never wait for the server. The next character or the next link uses the new list.
      this.listAgain(connectionId, path, { maximumAge: SUGGESTION_LIST_MAX_AGE_MS }).catch((error: unknown) =>
        this.options.onError("The files of a vault could not be listed again.", error)
      );
    }
    return index.files.size > 0 ? suggestFiles(index.files.keys(), index.identity.path, text, parentFolder(path)) : null;
  }

  /**
   * Lists the vault around `path`, but uses the result of a listing that ended a short time ago. `missing` is a file that
   * does not exist now, so a list with this file is too old.
   */
  private async listAgain(
    connectionId: string,
    path: string,
    { maximumAge, missing }: { maximumAge: number; missing?: string }
  ): Promise<Listing> {
    const recent = (): Listing | null => {
      const index = this.findIndex(connectionId, path);
      if (!index?.listed || !index.wasListedAfter(this.now() - maximumAge)) return null;
      return missing !== undefined && index.files.has(missing) ? null : { index, problem: index.listed.problem };
    };
    try {
      // A listing can end while this request waits.
      return recent() ?? (await this.queue(connectionId).run(async () => recent() ?? (await this.list(connectionId, path))));
    } catch (error) {
      if (!(error instanceof NoteScanError)) throw error;
      const problem = error.failure;
      if (problem === "access-lost") await this.forgetConnection(connectionId);
      const index = this.findIndex(connectionId, path);
      if (index) index.listed = { at: this.now(), problem };
      return { index: null, problem };
    }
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
      if (index) problem = (await this.readChanges(index, deadline, problem === null)) ?? problem;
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
  private async list(connectionId: string, path: string, onFound?: (index: ScopeIndex) => void): Promise<Listing> {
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
          index.listed = { at: this.now(), problem };
          for (const note of deletedNotes) index.remove(note);
          if (index.storedId !== null) await cache.saveFiles(index.storedId, index.files, { deletedNotes, complete: false });
        }
        return { index, problem };
      }
    }
    return { index, problem: "connection" };
  }

  /** Reads the new and changed notes. Returns the reason if it did not read all of them. */
  private async readChanges(index: ScopeIndex, deadline: number, listComplete: boolean): Promise<NoteIndexProblem | null> {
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
    if (index.storedId !== null && listComplete) {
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
    const key = JSON.stringify([identity.connectionId, identity.path]);
    let index = this.indexes.find(
      (known) => known.identity.connectionId === identity.connectionId && known.identity.path === identity.path
    );
    if (!index) {
      let loading = this.loading.get(key);
      if (!loading) {
        loading = this.loadStored(identity).finally(() => this.loading.delete(key));
        this.loading.set(key, loading);
      }
      index = await loading;
    }
    if (touch) index.storedId = await this.options.cache.touch(identity, vault, this.now());
    return index;
  }

  private async loadStored(identity: ScopeIdentity): Promise<ScopeIndex> {
    const index = new ScopeIndex(identity);
    const cached = await this.options.cache.load(identity);
    if (cached) {
      index.storedId = cached.scope.id;
      index.files = cached.files;
      for (const { path, size, created, modified, note, error } of cached.notes) {
        index.set({ path, size, created, modified, note, error });
      }
    }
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
