import { formatConnectionPath } from "../../components/FileBrowser/formatConnectionPath";
import {
  COMPANION_SEARCH_UPDATE_REQUIRED,
  type FilesystemSearchClientError,
  type FilesystemSearchItem,
  type FilesystemSearchRecord,
  type FilesystemSearchRequest,
  validateFilesystemSearchQuery,
} from "../../services/filesystemSearchContract";
import { FilesystemSearchStartError, startFilesystemSearch } from "../../services/filesystemSearchService";
import { SearchStreamError } from "../../services/filesystemSearchStream";
import { FileType } from "../../types";
import { getFileTypeByExtension, isImageFile } from "../../utils/FileTypeRegistry";
import { randomUuid } from "../../utils/randomUuid";
import {
  type BrowserItem,
  type ContentItemHandle,
  physicalItem,
  physicalLocation,
  type VirtualItemHandle,
  virtualItem,
  virtualLocation,
} from "./contentProviders";

type Terminal = Extract<FilesystemSearchRecord, { type: "terminal" }>;

export interface FilesystemSearchSession {
  id: string;
  request: FilesystemSearchRequest;
  requestId: string | null;
  rows: FilesystemSearchRow[];
  status: "running" | "finished" | "interrupted";
  terminal: Terminal | null;
  /** Server-supplied failure text, shown as is. */
  error: string | null;
  /** A known failure that has its own translated message. */
  errorCode?: typeof COMPANION_SEARCH_UPDATE_REQUIRED | FilesystemSearchClientError;
}

export interface FilesystemSearchRow {
  item: BrowserItem;
}

type SearchRunner = typeof startFilesystemSearch;

function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** Result keys identify the source and real target, not a display path or file name. */
export function searchResultItem(connectionId: string, result: FilesystemSearchItem): BrowserItem {
  if (result.target.kind === "physical") {
    const parent = parentPath(result.target.path);
    return physicalItem(physicalLocation(connectionId, parent), { ...result.entry, path: result.target.path });
  }
  const parent = parentPath(result.target.member_path);
  const source = physicalLocation(connectionId, result.target.archive_path);
  return virtualItem(virtualLocation("zip", connectionId, source, parent), {
    ...result.entry,
    path: result.target.member_path,
    archive_entry_state: result.archive_state,
  });
}

/** Formats the folder or archive in which a search started, for display only. */
export function formatSearchRequestRoot(
  { source, root }: Pick<FilesystemSearchRequest, "source" | "root">,
  getConnectionName: (connectionId: string) => string
): string {
  return formatConnectionPath(
    getConnectionName(source.id),
    root.kind === "archive" ? [root.path, root.member_path].filter(Boolean).join("/") : root.path
  );
}

/** The parent location relative to the search root, for display only. */
export function searchResultLocation(request: FilesystemSearchRequest, result: FilesystemSearchItem): string {
  const relative = (path: string, root: string) => (root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);
  if (result.target.kind === "physical") {
    return parentPath(relative(result.target.path, request.root.path));
  }
  if (request.root.kind === "archive" && result.target.archive_path === request.root.path) {
    return parentPath(relative(result.target.member_path, request.root.member_path));
  }
  const archive = relative(result.target.archive_path, request.root.path);
  const memberParent = parentPath(result.target.member_path);
  return memberParent ? `${archive}/${memberParent}` : archive;
}

/** A gallery has one connection and, for ZIP members, one archive. */
export function isSearchResultFromSource(handle: ContentItemHandle, connectionId: string, virtualSource?: VirtualItemHandle): boolean {
  if (handle.location.connectionId !== connectionId) return false;
  if (handle.kind === "physical") return virtualSource === undefined;
  return (
    virtualSource !== undefined &&
    handle.location.providerId === virtualSource.location.providerId &&
    handle.location.source.path === virtualSource.location.source.path
  );
}

/** The image paths of one source, in the given order. Results in subfolders keep their real paths. */
export function getSearchGalleryImages(items: readonly BrowserItem[], connectionId: string, virtualSource?: VirtualItemHandle): string[] {
  return items
    .filter(
      ({ entry, handle }) =>
        entry.type === FileType.FILE &&
        entry.is_readable &&
        isImageFile(entry.name) &&
        isSearchResultFromSource(handle, connectionId, virtualSource)
    )
    .map(({ handle }) => handle.path);
}

/** Matches a path and everything below it, but not a sibling with the same prefix. */
export function isPathAtOrBelow(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** The path on the connection. For a ZIP member, this is the path of the ZIP file. */
function connectionPath(handle: ContentItemHandle): string {
  return handle.kind === "physical" ? handle.path : handle.location.source.path;
}

function fileExtension(name: string): string {
  const separator = name.lastIndexOf(".");
  return separator > 0 ? name.slice(separator).toLowerCase() : "";
}

function toSearchRow(item: BrowserItem, location: string | undefined): FilesystemSearchRow {
  return { item: { ...item, entry: { ...item.entry, browser_identity: item.key, search_location: location } } };
}

function renameSearchRow(row: FilesystemSearchRow, newName: string, newPath: string): FilesystemSearchRow {
  const { entry, handle } = row.item;
  const mimeType = fileExtension(entry.name) === fileExtension(newName) ? entry.mime_type : getFileTypeByExtension(newName)?.mimeTypes[0];
  return toSearchRow(
    physicalItem(physicalLocation(handle.location.connectionId, parentPath(newPath)), {
      ...entry,
      name: newName,
      path: newPath,
      mime_type: mimeType,
    }),
    entry.search_location
  );
}

/**
 * Owns independent requests for one browser lifetime. Closing a session or
 * disposing the owner rejects late records even when a transport ignores abort.
 */
export class FilesystemSearchSessions {
  private readonly sessions = new Map<string, FilesystemSearchSession>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Set<() => void>();
  /** Paths that the app removed or renamed while a scan runs. A late result at or below them is stale. */
  private readonly obsoletePaths = new Map<string, Set<string>>();
  private disposed = false;

  constructor(private readonly run: SearchRunner = startFilesystemSearch) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(id: string): FilesystemSearchSession | undefined {
    return this.sessions.get(id);
  }

  start(request: FilesystemSearchRequest): string {
    if (this.disposed) throw new Error("The search session is closed. Open the browser and try again.");
    const queryError = validateFilesystemSearchQuery(request.query);
    if (queryError === "empty") throw new Error("Enter a name or pattern to search.");
    if (queryError === "too-long") throw new Error("Search term is too long. Use a shorter term and retry.");
    const id = randomUuid();
    const snapshot: FilesystemSearchRequest = { ...request, source: { ...request.source }, root: { ...request.root } };
    const controller = new AbortController();
    this.sessions.set(id, { id, request: snapshot, requestId: null, rows: [], status: "running", terminal: null, error: null });
    this.controllers.set(id, controller);
    this.notify();

    const current = () => !controller.signal.aborted && this.controllers.get(id) === controller && this.sessions.has(id);
    const publish = (record: FilesystemSearchRecord) => {
      if (!current()) return;
      const session = this.sessions.get(id)!;
      if (session.status !== "running") return;
      if (record.type === "start") {
        this.sessions.set(id, { ...session, requestId: record.request_id });
      } else if (record.type === "batch") {
        const rows = [...session.rows];
        const seen = new Set(rows.map(({ item }) => item.key));
        const obsoletePaths = [...(this.obsoletePaths.get(id) ?? [])];
        for (const result of record.results) {
          const item = searchResultItem(snapshot.source.id, result);
          if (seen.has(item.key) || obsoletePaths.some((path) => isPathAtOrBelow(connectionPath(item.handle), path))) continue;
          seen.add(item.key);
          rows.push(toSearchRow(item, searchResultLocation(snapshot, result)));
        }
        this.sessions.set(id, { ...session, rows });
      } else {
        this.sessions.set(id, { ...session, terminal: record, status: "finished" });
      }
      this.notify();
    };

    void Promise.resolve()
      .then(() => (current() ? this.run(snapshot, controller.signal, publish) : undefined))
      .then(() => {
        if (!current()) return;
        const session = this.sessions.get(id)!;
        if (!session.terminal) {
          this.sessions.set(id, { ...session, status: "interrupted", error: null });
          this.notify();
        }
      })
      .catch((error: unknown) => {
        if (!current()) return;
        const session = this.sessions.get(id)!;
        const startError = error instanceof FilesystemSearchStartError ? error : undefined;
        this.sessions.set(id, {
          ...session,
          status: "interrupted",
          error: startError?.detail ?? null,
          errorCode:
            snapshot.source.kind === "local" && startError?.code === COMPANION_SEARCH_UPDATE_REQUIRED
              ? COMPANION_SEARCH_UPDATE_REQUIRED
              : error instanceof SearchStreamError
                ? error.code
                : startError && startError.detail === undefined
                  ? "start_failed"
                  : undefined,
        });
        this.notify();
      })
      .finally(() => {
        if (this.controllers.get(id) !== controller) return;
        this.controllers.delete(id);
        this.obsoletePaths.delete(id);
      });
    return id;
  }

  /** Removes a confirmed missing item from every search, with all rows below that folder or inside that ZIP. */
  removeItem(connectionId: string, path: string): void {
    this.updateRows(connectionId, path, (rows) => rows.filter(({ item }) => !isPathAtOrBelow(connectionPath(item.handle), path)));
  }

  /** Keeps the row of a renamed item with its new identity. Rows below or inside it lose their paths and are removed. */
  renameItem(connectionId: string, path: string, newName: string): void {
    const parent = parentPath(path);
    const newPath = parent ? `${parent}/${newName}` : newName;
    this.updateRows(connectionId, path, (rows) => {
      const renamed = rows.find(({ item }) => item.handle.kind === "physical" && item.handle.path === path);
      const replacement = renamed && renameSearchRow(renamed, newName, newPath);
      return rows.flatMap((row) => {
        if (row === renamed && replacement) return [replacement];
        if (isPathAtOrBelow(connectionPath(row.item.handle), path)) return [];
        return replacement && row.item.key === replacement.item.key ? [] : [row];
      });
    });
  }

  close(id: string): void {
    this.controllers.get(id)?.abort();
    this.controllers.delete(id);
    this.obsoletePaths.delete(id);
    if (this.sessions.delete(id)) this.notify();
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.obsoletePaths.clear();
    this.sessions.clear();
    this.listeners.clear();
  }

  private updateRows(connectionId: string, obsoletePath: string, update: (rows: FilesystemSearchRow[]) => FilesystemSearchRow[]): void {
    let changed = false;
    for (const [id, session] of this.sessions) {
      if (session.request.source.id !== connectionId) continue;
      if (session.status === "running") {
        const paths = this.obsoletePaths.get(id) ?? new Set<string>();
        this.obsoletePaths.set(id, paths.add(obsoletePath));
      }
      if (!session.rows.some(({ item }) => isPathAtOrBelow(connectionPath(item.handle), obsoletePath))) continue;
      this.sessions.set(id, { ...session, rows: update(session.rows) });
      changed = true;
    }
    if (changed) this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
