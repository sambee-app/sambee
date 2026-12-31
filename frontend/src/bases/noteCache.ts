import { isInScope } from "./noteFiles";
import type { FileFacts, NoteReadError } from "./noteScan";
import { NOTE_PARSER_VERSION, type ParsedNote } from "./notes/noteParser";

const DATABASE = "sambee-notes";
/** Increase this number if the format of the records changes. */
const RECORD_FORMAT = 2;
const FORMAT_FACTOR = 1_000;
/** A new version of the parser or of the format deletes everything, because the database upgrade starts empty. */
export const NOTE_CACHE_VERSION = RECORD_FORMAT * FORMAT_FACTOR + NOTE_PARSER_VERSION;
export const UNUSED_SCOPE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1_000;

const STORES = { scopes: "scopes", files: "files", notes: "notes" } as const;
const SCOPE_INDEX = "identity";

/** Everything that Sambee needs from a note. It does not contain the text. */
export interface NoteRecord extends FileFacts {
  path: string;
  /** Missing if the note could not be read. */
  note?: ParsedNote;
  error?: NoteReadError;
}

/** A vault or folder of one connection, for one account. */
export interface ScopeIdentity {
  account: string;
  connectionId: string;
  path: string;
}

export interface StoredScope extends ScopeIdentity {
  id: number;
  vault: boolean;
  lastUsed: number;
  /** The end of the last complete update. `null` until all notes were read one time. */
  updatedAt: number | null;
}

export interface CachedScope {
  scope: StoredScope;
  files: ReadonlyMap<string, FileFacts>;
  notes: readonly NoteRecord[];
}

const completed = <Result>(request: IDBRequest<Result>): Promise<Result> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const committed = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException("The transaction was stopped.", "AbortError"));
  });

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, NOTE_CACHE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const store of Array.from(database.objectStoreNames)) database.deleteObjectStore(store);
      const scopes = database.createObjectStore(STORES.scopes, { keyPath: "id", autoIncrement: true });
      scopes.createIndex(SCOPE_INDEX, ["account", "connectionId", "path"], { unique: true });
      database.createObjectStore(STORES.files);
      database.createObjectStore(STORES.notes, { keyPath: ["scope", "path"] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new DOMException("Another tab uses an older version of the note data.", "InvalidStateError"));
  });
}

/** Sorts scopes that contain the same file. */
export const smallestScopeFirst = (left: Pick<ScopeIdentity, "path">, right: Pick<ScopeIdentity, "path">): number =>
  right.path.length - left.path.length;

const notesOf = (scope: number): IDBKeyRange => IDBKeyRange.bound([scope], [scope, []]);

/**
 * Stores note records in the browser, so that suggestions and bases are available immediately. If the browser storage is
 * full or blocked, the functions report it one time and do nothing. Everything then works in memory.
 */
export class NoteCache {
  private database: Promise<IDBDatabase> | null = null;
  private failed = false;

  constructor(private readonly onFailure: (error: unknown) => void) {}

  /** Finds the stored scopes that contain the file. The smallest one comes first. */
  findScopes(account: string, connectionId: string, path: string): Promise<readonly StoredScope[]> {
    return this.attempt<readonly StoredScope[]>([], async (database) => {
      const scopes = await this.scopes(database, account, connectionId);
      return scopes.filter((scope) => isInScope(path, scope.path)).sort(smallestScopeFirst);
    });
  }

  load(identity: ScopeIdentity): Promise<CachedScope | null> {
    return this.attempt(null, async (database) => {
      const transaction = database.transaction(Object.values(STORES), "readonly");
      const { account, connectionId, path } = identity;
      const scope: StoredScope | undefined = await completed(
        transaction.objectStore(STORES.scopes).index(SCOPE_INDEX).get([account, connectionId, path])
      );
      if (!scope) return null;
      const [files, notes] = await Promise.all([
        completed(transaction.objectStore(STORES.files).get(scope.id)) as Promise<ReadonlyMap<string, FileFacts> | undefined>,
        completed(transaction.objectStore(STORES.notes).getAll(notesOf(scope.id))) as Promise<NoteRecord[]>,
      ]);
      return { scope, files: files ?? new Map(), notes };
    });
  }

  /** Creates the scope, or records that it was used now. */
  touch(identity: ScopeIdentity, vault: boolean, now: number): Promise<number | null> {
    return this.attempt(null, async (database) => {
      const transaction = database.transaction(STORES.scopes, "readwrite");
      const done = committed(transaction);
      const store = transaction.objectStore(STORES.scopes);
      const { account, connectionId, path } = identity;
      const known: StoredScope | undefined = await completed(store.index(SCOPE_INDEX).get([account, connectionId, path]));
      const scope = known ? { ...known, vault, lastUsed: now } : { account, connectionId, path, vault, lastUsed: now, updatedAt: null };
      const id = await completed(store.put(scope));
      await done;
      return Number(id);
    });
  }

  /** Saves the result of reading notes. `deleted` are notes that do not exist now. */
  saveNotes(scope: number, records: readonly NoteRecord[], deleted: readonly string[] = []): Promise<void> {
    return this.attempt(undefined, async (database) => {
      const transaction = database.transaction([STORES.scopes, STORES.notes], "readwrite");
      const done = committed(transaction);
      // Another tab can delete the data during an update. Then do not create it again.
      if (await completed(transaction.objectStore(STORES.scopes).get(scope))) {
        for (const record of records) transaction.objectStore(STORES.notes).put({ scope, ...record });
        for (const path of deleted) transaction.objectStore(STORES.notes).delete([scope, path]);
      }
      await done;
    });
  }

  /**
   * Saves the result of a listing. `files` is `null` if the stored files are the same. `deletedNotes` must be empty if the
   * listing was not complete. Returns true if the data is stored.
   */
  saveFiles(
    scope: number,
    files: ReadonlyMap<string, FileFacts> | null,
    { deletedNotes = [], updatedAt }: { deletedNotes?: readonly string[]; updatedAt?: number }
  ): Promise<boolean> {
    return this.attempt(false, async (database) => {
      const transaction = database.transaction(Object.values(STORES), "readwrite");
      const done = committed(transaction);
      const scopes = transaction.objectStore(STORES.scopes);
      const stored: StoredScope | undefined = await completed(scopes.get(scope));
      if (stored) {
        if (updatedAt !== undefined) scopes.put({ ...stored, updatedAt });
        if (files) transaction.objectStore(STORES.files).put(new Map(files), scope);
        for (const path of deletedNotes) transaction.objectStore(STORES.notes).delete([scope, path]);
      }
      await done;
      return stored !== undefined;
    });
  }

  /** Deletes the notes and files of one scope, for example before all notes are read again. */
  deleteScope(id: number): Promise<boolean> {
    return this.deleteScopes((scope) => scope.id === id);
  }

  deleteAccount(account: string): Promise<boolean> {
    return this.deleteScopes((scope) => scope.account === account);
  }

  deleteConnection(account: string, connectionId: string): Promise<boolean> {
    return this.deleteScopes((scope) => scope.account === account && scope.connectionId === connectionId);
  }

  /**
   * Deletes data that nobody needs: scopes that were not used for a long time, and connections that the user does not
   * have now. A missing local drive is not a loss of access, so its data stays.
   */
  deleteObsolete(account: string, { isRemoved, now }: { isRemoved: (connectionId: string) => boolean; now: number }): Promise<boolean> {
    const oldest = now - UNUSED_SCOPE_DAYS * DAY_MS;
    return this.deleteScopes((scope) => scope.lastUsed < oldest || (scope.account === account && isRemoved(scope.connectionId)));
  }

  async close(): Promise<void> {
    const database = this.database;
    this.database = null;
    (await database?.catch(() => null))?.close();
  }

  private async scopes(database: IDBDatabase, account: string, connectionId: string): Promise<StoredScope[]> {
    const index = database.transaction(STORES.scopes, "readonly").objectStore(STORES.scopes).index(SCOPE_INDEX);
    return completed(index.getAll(IDBKeyRange.bound([account, connectionId], [account, connectionId, []])));
  }

  /** Returns true if the data is gone. */
  private deleteScopes(matches: (scope: StoredScope) => boolean): Promise<boolean> {
    return this.attempt(false, async (database) => {
      const transaction = database.transaction(Object.values(STORES), "readwrite");
      const done = committed(transaction);
      const scopes: StoredScope[] = await completed(transaction.objectStore(STORES.scopes).getAll());
      for (const { id } of scopes.filter(matches)) {
        transaction.objectStore(STORES.scopes).delete(id);
        transaction.objectStore(STORES.files).delete(id);
        transaction.objectStore(STORES.notes).delete(notesOf(id));
      }
      await done;
      return true;
    });
  }

  private async attempt<Result>(fallback: Result, action: (database: IDBDatabase) => Promise<Result>): Promise<Result> {
    try {
      this.database ??= openDatabase().then((database) => {
        // A newer version of Sambee in another tab must be able to replace the database.
        database.onversionchange = () => {
          database.close();
          this.database = null;
        };
        database.onclose = () => {
          this.database = null;
        };
        return database;
      });
      return await action(await this.database);
    } catch (error) {
      this.database = null;
      if (!this.failed) this.onFailure(error);
      this.failed = true;
      return fallback;
    }
  }
}
