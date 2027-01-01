import { type NoteCache, type NoteRecord, type ScopeIdentity, smallestScopeFirst } from "./noteCache";
import { findLinkedFiles, isInHiddenFolder, isInScope, parentFolder, pathInScope, suggestFiles } from "./noteFiles";
import type { LinkedFiles, NoteIndexQueries, NoteLocation } from "./noteIndexProtocol";
import { EMPTY_NOTE_INDEX, type NoteIndexProblem, type NoteIndexState } from "./noteIndexState";
import {
  type FileFacts,
  isNotePath,
  listNotes,
  NOTE_SCAN_LIMITS,
  NOTHING_SKIPPED,
  type NoteListEnd,
  NoteScanError,
  type NoteSource,
  readNotes,
  type SkippedEntries,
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
  source_failure: "connection",
  platform_unsupported: "platform-unsupported",
};

/** What a document or a base gets after the user lost the access. */
const ACCESS_LOST_STATE: NoteIndexState = { ...EMPTY_NOTE_INDEX, phase: "ready", problem: "access-lost" };

/** For the user, it makes no difference if the connection is gone, or if the server refuses the session or the pairing. */
const problemOf = ({ failure }: NoteScanError): NoteIndexProblem => (failure === "access-refused" ? "access-lost" : failure);

const sameFacts = (left: FileFacts, right: FileFacts): boolean => left.size === right.size && left.modified === right.modified;

function sameFiles(left: ReadonlyMap<string, FileFacts>, right: ReadonlyMap<string, FileFacts>): boolean {
  if (left.size !== right.size) return false;
  for (const [path, facts] of right) {
    const known = left.get(path);
    if (!known || !sameFacts(known, facts) || known.created !== facts.created) return false;
  }
  return true;
}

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
  problemPath: string | null;
  /** The duration in milliseconds, without the time in the queue of the server. `null` if it is not known. */
  listingMs: number | null;
}

/** The notes and files of one vault or folder, as a base sees them. */
export interface NoteScope {
  readonly identity: ScopeIdentity;
  readonly records: ReadonlyMap<string, NoteRecord>;
  readonly files: ReadonlyMap<string, FileFacts>;
  readonly skipped: SkippedEntries;
  /** The end of the last complete update, also in an earlier session. */
  readonly updatedAt: number | null;
}

/** The notes and files of one vault or folder in memory. */
class ScopeIndex implements NoteScope {
  readonly records = new Map<string, NoteRecord>();
  readonly watchers = new Set<number>();
  readonly tags = new TagCounter();
  files: ReadonlyMap<string, FileFacts> = new Map();
  skipped = NOTHING_SKIPPED;
  updatedAt: number | null = null;
  storedId: number | null = null;
  /** The last files that the cache got. The files are the same as the stored ones only if this is the same object. */
  storedFiles: ReadonlyMap<string, FileFacts> | null = null;
  /** The end of the last listing in this session, and why it was not complete. */
  listed: { at: number; problem: NoteIndexProblem | null } | null = null;
  /** The last update of this session was complete. */
  current = false;
  /** Number of updates that run now. A base can start one while the tags are updated. */
  updates = 0;
  /** The user lost the access. This index is not in memory anymore, but an update can still wait with it. */
  accessEnded = false;
  /** Updates read the notes one after another. The next one then reads only the rest. */
  reading: Promise<unknown> = Promise.resolve();
  state: NoteIndexState = EMPTY_NOTE_INDEX;

  constructor(
    readonly identity: ScopeIdentity,
    /** False for the folder of a base that is not in a vault. */
    public vault: boolean
  ) {}

  get updating(): boolean {
    return this.updates > 0;
  }

  wasListedAfter(time: number): boolean {
    return this.listed !== null && this.listed.at >= time;
  }

  covers(account: string, connectionId: string, path: string): boolean {
    const { identity } = this;
    return identity.account === account && identity.connectionId === connectionId && isInScope(path, identity.path);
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

  removeAll(): void {
    for (const path of [...this.records.keys()]) this.remove(path);
  }
}

interface Watch {
  location: NoteLocation;
  /** Stops the update of a base. */
  stop: AbortController;
}

interface UpdateOptions {
  requireVault: boolean;
  /** Reads all notes again, also if the size and the time are the same. */
  rebuild?: boolean;
  signal: AbortSignal;
  onFound?: (index: ScopeIndex) => void;
}

interface ListOptions {
  requireVault: boolean;
  signal: AbortSignal;
  onWaiting?: () => void;
  onFound?: (index: ScopeIndex) => void;
}

interface ReadOptions {
  /** The time when the update must stop. */
  deadline: number;
  listComplete: boolean;
  /** Deletes the known notes first, so that all of them are read again. An incomplete list deletes nothing. */
  rebuild: boolean;
  signal: AbortSignal;
}

interface NoteIndexOptions {
  account: string;
  cache: NoteCache;
  createSource: (connectionId: string) => NoteSource;
  /** `scope` is `null` until the vault or folder is known. */
  onState: (watchId: number, state: NoteIndexState, scope: NoteScope | null) => void;
  onError: (message: string, error: unknown) => void;
  now?: () => number;
}

/** Keeps the notes of vaults in memory and on disk, and reads only what changed. It runs in a worker. */
export class NoteIndex {
  private readonly indexes: ScopeIndex[] = [];
  private readonly watched = new Map<number, Watch>();
  private readonly queues = new Map<string, RequestQueue>();
  /** Requests for the same vault share one index, also while it loads. */
  private readonly loading = new Map<string, Promise<ScopeIndex>>();
  /** Connections that the server refused. Their stored notes stay hidden until the server permits a request again. */
  private readonly withoutAccess = new Set<string>();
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
    this.watched.set(watchId, { location, stop: new AbortController() });
    const started = this.discovery.then(() => this.discover(watchId, location));
    this.discovery = started.then(
      ({ found }) => found,
      () => undefined
    );
    await (await started).finished;
  }

  /**
   * Updates the notes for a base. The scope is the vault around the base, or the folder of the base if there is no vault.
   * It always starts an update, because the user expects the current values.
   */
  async updateForBase(watchId: number, location: NoteLocation, { rebuild }: { rebuild: boolean }): Promise<void> {
    const watch = this.watched.get(watchId) ?? { location, stop: new AbortController() };
    this.watched.set(watchId, watch);
    await this.update(watchId, location, { requireVault: false, rebuild, signal: watch.stop.signal });
  }

  /** The update of a base stops if nobody else needs it. The saved notes stay, so the next update is shorter. */
  unwatch(watchId: number): void {
    const watch = this.watched.get(watchId);
    this.watched.delete(watchId);
    const indexes = this.indexes.filter((index) => index.watchers.delete(watchId));
    if (indexes.every((index) => index.watchers.size === 0)) watch?.stop.abort();
  }

  /**
   * Reads one note again after a save or a deletion in Sambee, before the next notes of a running update. Returns false if
   * the notes in memory still contain the old version.
   */
  async noteChanged({ connectionId, path }: NoteLocation): Promise<boolean> {
    if (!isNotePath(path)) return false;
    const { account, cache } = this.options;
    // A listing skips hidden folders, for example the trash of a vault.
    const isListed = (scope: string) => !isInHiddenFolder(pathInScope(path, scope));
    const stored = (await cache.findScopes(account, connectionId, path)).filter((scope) => isListed(scope.path));
    const vault = stored.find((scope) => scope.vault);
    // The new tags must be available immediately.
    if (vault && !this.findVault(connectionId, path)) {
      await this.load({ account, connectionId, path: vault.path }, vault.vault, { touch: false });
    }
    const indexes = this.indexes.filter((index) => index.covers(account, connectionId, path) && isListed(index.identity.path));
    const onlyStored = stored.filter(({ path: scope }) => !indexes.some((index) => index.identity.path === scope)).map(({ id }) => id);
    if (indexes.length === 0 && onlyStored.length === 0) return false;
    let isRead = false;
    try {
      isRead = await this.queue(connectionId).run(
        () => this.readInto(indexes, connectionId, [path], { signal: this.stop.signal, alsoStoreIn: onlyStored }),
        { urgent: true }
      );
    } catch (error) {
      // The next update finds the change, because the modified time is different.
      this.options.onError("A changed note was not read again. The next update corrects it.", error);
    }
    for (const index of indexes) this.publish(index, {}, { tags: true });
    return isRead;
  }

  async findKnown({
    connectionId,
    path,
    target,
    candidates,
  }: NoteIndexQueries["find-known"]["request"]): Promise<NoteIndexQueries["find-known"]["answer"]> {
    const known = await this.knownVault(connectionId, path);
    if (!known) return null;
    const paths = target === null ? [] : findLinkedFiles(known.files.keys(), known.identity.path, target);
    // A path from the root of the vault goes before the folder of the document, as in Obsidian.
    if (paths.length === 1) return paths;
    const exact = candidates.find((candidate) => known.files.has(candidate));
    if (exact) return [exact];
    return paths.length > 0 ? paths : null;
  }

  async findLinked({ connectionId, path, target, missing }: NoteIndexQueries["find-linked"]["request"]): Promise<LinkedFiles> {
    const known = missing === undefined ? await this.knownVault(connectionId, path) : null;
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
    const index = await this.knownVault(connectionId, path);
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
      const index = this.findVault(connectionId, path);
      if (!index?.listed || !index.wasListedAfter(this.now() - maximumAge)) return null;
      return missing !== undefined && index.files.has(missing)
        ? null
        : { index, problem: index.listed.problem, problemPath: null, listingMs: null };
    };
    try {
      // A listing can end while this request waits.
      return (
        recent() ??
        (await this.queue(connectionId).run(
          async () => recent() ?? (await this.list(connectionId, path, { requireVault: true, signal: this.stop.signal }))
        ))
      );
    } catch (error) {
      if (!(error instanceof NoteScanError)) throw error;
      const problem = problemOf(error);
      const index = this.findVault(connectionId, path);
      if (index) index.listed = { at: this.now(), problem };
      return { index: null, problem, problemPath: null, listingMs: null };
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

  /** The smallest vault in memory that contains the file. */
  private findVault(connectionId: string, path: string): ScopeIndex | undefined {
    return this.indexes
      .filter((index) => index.vault && index.covers(this.options.account, connectionId, path))
      .sort((left, right) => smallestScopeFirst(left.identity, right.identity))[0];
  }

  private async knownVault(connectionId: string, path: string): Promise<ScopeIndex | null> {
    return this.findVault(connectionId, path) ?? this.loadKnown(connectionId, path, (scope) => scope.vault);
  }

  /** The vault around the base, or its folder. */
  private async knownBaseScope(connectionId: string, path: string): Promise<ScopeIndex | null> {
    const folder = parentFolder(path);
    return (await this.knownVault(connectionId, path)) ?? this.loadKnown(connectionId, path, (scope) => scope.path === folder);
  }

  /** Loads the smallest stored scope that contains the file and fits the condition. */
  private async loadKnown(
    connectionId: string,
    path: string,
    fits: (scope: { path: string; vault: boolean }) => boolean
  ): Promise<ScopeIndex | null> {
    // `loadStored` also checks this, but reading the notes of a large vault from the disk takes time.
    if (this.withoutAccess.has(connectionId)) return null;
    const { account, cache } = this.options;
    const stored = (await cache.findScopes(account, connectionId, path)).find(fits);
    const index = stored ? await this.load({ account, connectionId, path: stored.path }, stored.vault, { touch: false }) : null;
    return index?.accessEnded ? null : index;
  }

  private publish(index: ScopeIndex, change: Partial<NoteIndexState>, { tags = false } = {}): void {
    index.state = { ...index.state, ...change, ...(tags ? { tags: index.tags.list() } : {}) };
    for (const watchId of index.watchers) this.options.onState(watchId, index.state, index);
  }

  private publishTo(watchId: number, state: NoteIndexState, scope: ScopeIndex | null): void {
    if (this.watched.has(watchId)) this.options.onState(watchId, state, scope);
  }

  /** The vault around a file can change at any time. Then the watch must not get the states of the old one anymore. */
  private moveWatch(watchId: number, target: ScopeIndex): void {
    if (!this.watched.has(watchId)) return;
    for (const index of this.indexes) index.watchers.delete(watchId);
    target.watchers.add(watchId);
  }

  private indexOfWatch(watchId: number): ScopeIndex | undefined {
    return this.indexes.find((index) => index.watchers.has(watchId));
  }

  /** `finished` ends with the update. The next request can start before that, as soon as the vault is known. */
  private async discover(watchId: number, location: NoteLocation): Promise<{ found: ScopeIndex | null; finished: Promise<void> }> {
    if (!this.watched.has(watchId)) return { found: null, finished: Promise.resolve() };
    const known = this.findVault(location.connectionId, location.path);
    if (known && (known.updating || known.current)) {
      this.moveWatch(watchId, known);
      this.publish(known, {});
      return { found: known, finished: Promise.resolve() };
    }
    return new Promise((resolve) => {
      const finished = this.update(watchId, location, {
        requireVault: true,
        signal: this.stop.signal,
        onFound: (index) => resolve({ found: index, finished }),
      }).finally(() => resolve({ found: null, finished: Promise.resolve() }));
    });
  }

  private async update(
    watchId: number,
    { connectionId, path }: NoteLocation,
    { requireVault, rebuild = false, signal, onFound }: UpdateOptions
  ): Promise<void> {
    const start = { phase: "listing", read: 0, total: 0, problem: null, problemPath: null } satisfies Partial<NoteIndexState>;
    const publishStart = (phase: "listing" | "waiting") => {
      const known = this.indexOfWatch(watchId) ?? (requireVault ? this.findVault(connectionId, path) : undefined);
      this.publishTo(watchId, { ...(known?.state ?? EMPTY_NOTE_INDEX), ...start, phase }, known ?? null);
    };
    publishStart("listing");
    const deadline = this.now() + NOTE_SCAN_LIMITS.update_seconds * MILLISECONDS;
    let index: ScopeIndex | null = null;
    let problem: NoteIndexProblem | null;
    let problemPath: string | null = null;
    let listingMs: number | null = null;
    try {
      const listed = await this.queue(connectionId).run(() =>
        this.list(connectionId, path, {
          requireVault,
          signal,
          onWaiting: () => publishStart("waiting"),
          onFound: (found) => {
            index = found;
            found.updates += 1;
            this.moveWatch(watchId, found);
            this.publish(found, start, { tags: true });
            onFound?.(found);
          },
        })
      );
      ({ index, problem, problemPath, listingMs } = listed);
      if (index) {
        const listComplete = problem === null;
        problem = (await this.readChangesInTurn(index, { deadline, listComplete, rebuild, signal })) ?? problem;
      }
    } catch (error) {
      if (this.stop.signal.aborted) return;
      if (signal.aborted) {
        this.finishUpdate(index, { phase: "idle", listingMs: null });
        return;
      }
      problem = error instanceof NoteScanError ? problemOf(error) : "connection";
      if (!(error instanceof NoteScanError)) this.options.onError("Reading the notes of a vault failed.", error);
    }
    // Another request can also find that the access ended while this update waits. Then the notes must not be visible again.
    if (index?.accessEnded) problem = "access-lost";
    if (problem === "access-lost") index = null;
    const result = index ?? (await this.knownAfterProblem(connectionId, path, problem, requireVault));
    if (!result) {
      this.publishTo(watchId, { ...EMPTY_NOTE_INDEX, phase: "ready", problem, problemPath }, null);
      return;
    }
    // Without a vault, the notes of a base are the best source of tags.
    if (problem === "no-vault") problem = null;
    this.moveWatch(watchId, result);
    result.current = problem === null;
    this.finishUpdate(result, { phase: "ready", problem, problemPath, listingMs }, { started: index !== null });
  }

  /** Stored notes that are still useful, although the server did not give a result. */
  private async knownAfterProblem(
    connectionId: string,
    path: string,
    problem: NoteIndexProblem | null,
    requireVault: boolean
  ): Promise<ScopeIndex | null> {
    if (problem === "no-vault") return this.loadKnown(connectionId, path, () => true);
    if (problem !== "connection" && problem !== "companion-unavailable") return null;
    return requireVault ? this.knownVault(connectionId, path) : this.knownBaseScope(connectionId, path);
  }

  private finishUpdate(index: ScopeIndex | null, change: Partial<NoteIndexState>, { started = true } = {}): void {
    if (!index) return;
    if (started) index.updates -= 1;
    // Another update still runs, and it reports its own end.
    this.publish(index, index.updating ? {} : change, { tags: true });
  }

  /** Lists all files of the vault around `path`. It reads no notes. */
  private async list(connectionId: string, path: string, options: ListOptions): Promise<Listing> {
    const { requireVault, signal, onWaiting, onFound } = options;
    const { account } = this.options;
    const files = new Map<string, FileFacts>();
    let index: ScopeIndex | null = null;
    let start: number | null = this.now();
    const records = listNotes(this.options.createSource(connectionId), path, { requireVault, signal });
    for await (const record of this.checkAccess(connectionId, records)) {
      if (record.type === "waiting") {
        // The server sends no record when the wait ends. The scope is the first record after it.
        start = null;
        onWaiting?.();
      } else if (record.type === "scope") {
        start ??= this.now();
        index = await this.load({ account, connectionId, path: record.path }, record.vault, { touch: true });
        onFound?.(index);
      } else if (record.type === "files") {
        for (const [file, facts] of record.files) files.set(file, facts);
      } else if (record.type === "end") {
        const problem = LIST_PROBLEMS[record.reason];
        if (index) {
          const deletedNotes = problem ? [] : Array.from(index.records.keys()).filter((note) => !files.has(note));
          // An incomplete listing removes nothing.
          const listed = problem ? new Map([...index.files, ...files]) : files;
          // An open base lists the files again and again. Usually, nothing changed, and then the browser stores nothing.
          if (!sameFiles(index.files, listed)) index.files = listed;
          index.skipped = record.skipped;
          index.listed = { at: this.now(), problem };
          for (const note of deletedNotes) index.remove(note);
          await this.storeFiles(index, { deletedNotes });
        }
        return { index, problem, problemPath: record.path, listingMs: start === null ? null : this.now() - start };
      }
    }
    return { index, problem: "connection", problemPath: null, listingMs: null };
  }

  private async storeFiles(index: ScopeIndex, change: { deletedNotes?: readonly string[]; updatedAt?: number }): Promise<void> {
    const { storedId, files } = index;
    const isStored = index.storedFiles === files;
    if (storedId === null || (isStored && !change.deletedNotes?.length && change.updatedAt === undefined)) return;
    const isSaved = await this.options.cache.saveFiles(storedId, isStored ? null : files, change);
    index.storedFiles = isSaved ? files : null;
  }

  /** Deletes the stored and the known notes of a scope, so that the update reads all of them. */
  private async clear(index: ScopeIndex): Promise<void> {
    const { cache } = this.options;
    index.removeAll();
    index.updatedAt = null;
    if (index.storedId !== null) await cache.deleteScope(index.storedId);
    index.storedId = await cache.touch(index.identity, index.vault, this.now());
    index.storedFiles = null;
    await this.storeFiles(index, {});
  }

  private readChangesInTurn(index: ScopeIndex, options: ReadOptions): Promise<NoteIndexProblem | null> {
    const result = index.reading.then(() => this.readChanges(index, options));
    index.reading = result.catch(() => undefined);
    return result;
  }

  /** Reads the new and changed notes. Returns the reason if it did not read all of them. */
  private async readChanges(index: ScopeIndex, { deadline, listComplete, rebuild, signal }: ReadOptions): Promise<NoteIndexProblem | null> {
    const { connectionId } = index.identity;
    // The update can wait a long time for other requests. It must not delete or read notes if it cannot continue after that.
    const runStep = (step: () => Promise<NoteIndexProblem | null>): Promise<NoteIndexProblem | null> =>
      this.queue(connectionId).run(async () => {
        signal.throwIfAborted();
        if (index.accessEnded) return "access-lost";
        return this.now() >= deadline ? "time-limit" : step();
      });
    if (rebuild && listComplete) {
      // A note that is saved now must not get lost between the old and the new data, so this step is also in the queue.
      const problem = await runStep(async () => {
        await this.clear(index);
        return null;
      });
      if (problem) return problem;
    }
    const changed = Array.from(index.files)
      .filter(([path, facts]) => {
        const known = index.records.get(path);
        return isNotePath(path) && (!known || !sameFacts(known, facts) || isRetried(known));
      })
      .map(([path]) => path);
    for (let position = 0; position < changed.length; position += NOTE_SCAN_LIMITS.read_notes) {
      this.publish(index, { phase: "reading", read: position, total: changed.length }, { tags: position > 0 });
      const paths = changed.slice(position, position + NOTE_SCAN_LIMITS.read_notes);
      const onWaiting = () => this.publish(index, { phase: "waiting" });
      const problem = await runStep(async () =>
        (await this.readInto([index], connectionId, paths, { signal, onWaiting })) ? null : "connection"
      );
      if (problem) return problem;
    }
    if (!listComplete) return null;
    index.updatedAt = this.now();
    await this.storeFiles(index, { updatedAt: index.updatedAt });
    return null;
  }

  /** Reads notes, and stores only their properties, tags, and links. The text is not kept. */
  private async readInto(
    indexes: readonly ScopeIndex[],
    connectionId: string,
    paths: readonly string[],
    { signal, alsoStoreIn = [], onWaiting }: { signal: AbortSignal; alsoStoreIn?: readonly number[]; onWaiting?: () => void }
  ): Promise<boolean> {
    signal.throwIfAborted();
    const records: NoteRecord[] = [];
    const deleted: string[] = [];
    let complete = false;
    try {
      const answers = readNotes(this.options.createSource(connectionId), paths, { signal });
      for await (const record of this.checkAccess(connectionId, answers)) {
        if (record.type === "waiting") onWaiting?.();
        else if (record.type === "note") records.push({ path: record.path, ...record.facts, ...this.parse(record.text) });
        else if (record.type === "end") complete = record.complete;
        else if (record.error === "not_found") deleted.push(record.path);
        else {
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
        for (const path of deleted) index.remove(path);
        // The list can contain many files, so copy it only if a note changed after the listing.
        if (newFacts.size > 0 || deleted.some((path) => index.files.has(path))) {
          const files = new Map([...index.files, ...newFacts]);
          for (const path of deleted) files.delete(path);
          index.files = files;
        }
      }
      const storedIds = indexes.map(({ storedId }) => storedId).filter((id) => id !== null);
      for (const id of [...storedIds, ...alsoStoreIn]) await this.options.cache.saveNotes(id, records, deleted);
    }
    return complete;
  }

  /** An error in one note must not stop the update of all other notes. */
  private parse(text: string): Pick<NoteRecord, "note" | "error"> {
    try {
      return { note: parseNote(text) };
    } catch (error) {
      this.options.onError("A note could not be parsed. Bases list it as a note that Sambee could not read.", error);
      return { error: "unreadable" };
    }
  }

  private async load(identity: ScopeIdentity, vault: boolean, { touch }: { touch: boolean }): Promise<ScopeIndex> {
    const key = JSON.stringify([identity.connectionId, identity.path]);
    let index = this.indexes.find(
      (known) => known.identity.connectionId === identity.connectionId && known.identity.path === identity.path
    );
    if (!index) {
      let loading = this.loading.get(key);
      if (!loading) {
        loading = this.loadStored(identity, vault).finally(() => this.loading.delete(key));
        this.loading.set(key, loading);
      }
      index = await loading;
    }
    if (touch) {
      // The user can create or remove a vault at any time.
      index.vault = vault;
      const storedId = await this.options.cache.touch(identity, vault, this.now());
      // Another tab can delete the stored data. Then the new entry is empty.
      if (storedId !== index.storedId) index.storedFiles = null;
      index.storedId = storedId;
    }
    return index;
  }

  private async loadStored(identity: ScopeIdentity, vault: boolean): Promise<ScopeIndex> {
    const index = new ScopeIndex(identity, vault);
    const cached = await this.options.cache.load(identity);
    if (this.withoutAccess.has(identity.connectionId)) {
      // The access ended before this, or while the browser read the data. Then the notes must not get into memory.
      index.accessEnded = true;
      return index;
    }
    if (cached) {
      index.storedId = cached.scope.id;
      index.updatedAt = cached.scope.updatedAt;
      index.files = cached.files;
      index.storedFiles = cached.files;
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

  /**
   * Passes the records of a request on, and finds out if the user still has access. This is a part of the request, so the
   * next request of the connection starts only after the notes are gone.
   */
  private async *checkAccess<Item>(connectionId: string, records: AsyncGenerator<Item, void, void>): AsyncGenerator<Item, void, void> {
    try {
      for await (const record of records) {
        this.withoutAccess.delete(connectionId);
        yield record;
      }
    } catch (error) {
      if (error instanceof NoteScanError && problemOf(error) === "access-lost") {
        this.hideConnection(connectionId);
        // After a refused session or pairing, the stored notes stay for the next sign-in.
        if (error.failure === "access-lost") await this.options.cache.deleteConnection(this.options.account, connectionId);
      }
      throw error;
    }
  }

  /** Removes the notes of a connection from memory, and from all documents and bases that show them. */
  private hideConnection(connectionId: string): void {
    this.withoutAccess.add(connectionId);
    for (const index of this.indexes.filter(({ identity }) => identity.connectionId === connectionId)) {
      this.indexes.splice(this.indexes.indexOf(index), 1);
      index.accessEnded = true;
      const watchers = [...index.watchers];
      index.watchers.clear();
      for (const watchId of watchers) this.publishTo(watchId, ACCESS_LOST_STATE, null);
    }
  }
}
