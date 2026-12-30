import contract from "../../../shared/note-scan/contract.json";
import { NdjsonError, readNdjson } from "../services/ndjson";

export type NoteScanRoute = "note-list" | "note-read";
export const NOTE_SCAN_LIMITS = contract.limits;
const NOTE_EXTENSION = contract.note_extension;

/** The size and the modified time decide if a file changed. The created time is only a value for bases. */
export interface FileFacts {
  size: number | null;
  created: string | null;
  modified: string | null;
}

export type NoteReadError = "not_found" | "access_denied" | "too_large" | "not_utf8" | "unreadable";

export type NoteListEnd =
  | "complete"
  | "partial"
  | "no_vault"
  | "entry_limit"
  | "note_limit"
  | "time_limit"
  | "access_denied"
  | "not_found"
  | "access_lost"
  | "source_failure"
  | "platform_unsupported";

/** What a listing did not contain. It can still be complete, because the user has no access to these files. */
export interface SkippedEntries {
  /** The server names only some of the folders. */
  deniedFolders: readonly string[];
  deniedFolderCount: number;
  unsafeNameCount: number;
}
export const NOTHING_SKIPPED: SkippedEntries = { deniedFolders: [], deniedFolderCount: 0, unsafeNameCount: 0 };

export type NoteListRecord =
  | { type: "waiting" }
  | { type: "scope"; path: string; vault: boolean }
  | { type: "files"; files: ReadonlyMap<string, FileFacts> }
  /** `path` is the folder that stopped the listing, for example a parent folder without access. */
  | { type: "end"; reason: NoteListEnd; path: string | null; skipped: SkippedEntries };

export type NoteReadRecord =
  | { type: "waiting" }
  | { type: "note"; path: string; text: string; facts: FileFacts }
  | { type: "note_error"; path: string; error: NoteReadError }
  | { type: "end"; complete: boolean };

/** `access-lost`: the connection does not exist for this user. The stored data must go away. */
export type NoteScanFailure = "access-lost" | "companion-update" | "companion-unavailable" | "connection";

export class NoteScanError extends Error {
  constructor(
    readonly failure: NoteScanFailure,
    options?: ErrorOptions
  ) {
    super(`Notes are not available (${failure}).`, options);
    this.name = "NoteScanError";
  }
}

/** Returns the address and the headers for one request. */
export type PrepareNoteScanRequest = (route: NoteScanRoute) => Promise<{ url: string; headers: Record<string, string> }>;

export interface NoteSource {
  local: boolean;
  prepare: PrepareNoteScanRequest;
}

export const isNotePath = (path: string): boolean => path.toLowerCase().endsWith(NOTE_EXTENSION);

type JsonObject = Record<string, unknown>;

const LIST_ENDS: ReadonlySet<unknown> = new Set<NoteListEnd>([
  "complete",
  "partial",
  "no_vault",
  "entry_limit",
  "note_limit",
  "time_limit",
  "access_denied",
  "not_found",
  "access_lost",
  "source_failure",
  "platform_unsupported",
]);
const READ_ERRORS: ReadonlySet<unknown> = new Set<NoteReadError>(["not_found", "access_denied", "too_large", "not_utf8", "unreadable"]);

function invalid(): never {
  throw new NdjsonError("invalid");
}

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : invalid();
}

const asText = (value: unknown): string => (typeof value === "string" ? value : invalid());
const asOptionalText = (value: unknown): string | null => (value === null || value === undefined ? null : asText(value));

const asCount = (value: unknown): number =>
  value === undefined ? 0 : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : invalid();
const asTexts = (value: unknown): string[] => (value === undefined ? [] : Array.isArray(value) ? value.map(asText) : invalid());

function parseFacts(value: JsonObject): FileFacts {
  const size = value["size"] ?? null;
  if (size !== null && !(typeof size === "number" && Number.isSafeInteger(size) && size >= 0)) return invalid();
  return { size, created: asOptionalText(value["created_at"]), modified: asOptionalText(value["modified_at"]) };
}

function parseListRecord(value: unknown): NoteListRecord {
  const record = asObject(value);
  switch (record["type"]) {
    case "waiting":
      return { type: "waiting" };
    case "scope":
      if (record["version"] !== contract.version || typeof record["vault"] !== "boolean") return invalid();
      return { type: "scope", path: asText(record["path"]), vault: record["vault"] };
    case "files": {
      const files = record["files"];
      if (!Array.isArray(files)) return invalid();
      return {
        type: "files",
        files: new Map(
          files.map((item: unknown) => {
            const file = asObject(item);
            return [asText(file["path"]), parseFacts(file)];
          })
        ),
      };
    }
    case "end":
      if (!LIST_ENDS.has(record["reason"])) return invalid();
      return {
        type: "end",
        reason: record["reason"] as NoteListEnd,
        path: asOptionalText(record["path"]),
        skipped: {
          deniedFolders: asTexts(record["denied_folders"]),
          deniedFolderCount: asCount(record["denied_folder_count"]),
          unsafeNameCount: asCount(record["unsafe_name_count"]),
        },
      };
    default:
      return invalid();
  }
}

function parseReadRecord(value: unknown): NoteReadRecord {
  const record = asObject(value);
  switch (record["type"]) {
    case "waiting":
      return { type: "waiting" };
    case "note":
      return { type: "note", path: asText(record["path"]), text: asText(record["text"]), facts: parseFacts(record) };
    case "note_error":
      if (!READ_ERRORS.has(record["error"])) return invalid();
      return { type: "note_error", path: asText(record["path"]), error: record["error"] as NoteReadError };
    case "end":
      return { type: "end", complete: record["reason"] === "complete" };
    default:
      return invalid();
  }
}

async function startFailure(response: Response, local: boolean): Promise<NoteScanFailure> {
  if (response.status !== 404) return local && response.status === 403 ? "companion-unavailable" : "connection";
  if (!local) return "access-lost";
  // An older Companion does not know the address. Its own errors have a code.
  const body: unknown = await response.json().catch(() => null);
  return body !== null && typeof body === "object" && "code" in body ? "connection" : "companion-update";
}

async function* request<Item extends { type: string }>(
  source: NoteSource,
  route: NoteScanRoute,
  body: object,
  parse: (value: unknown) => Item,
  signal: AbortSignal
): AsyncGenerator<Item, void, void> {
  let ended = false;
  try {
    const { url, headers } = await source.prepare(route);
    signal.throwIfAborted();
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify({ version: contract.version, ...body }),
      signal,
    });
    if (!response.ok || !response.body) throw new NoteScanError(await startFailure(response, source.local));
    for await (const value of readNdjson(response.body, contract.limits.stream_record_bytes)) {
      const record = parse(value);
      if (ended) invalid();
      ended = record.type === "end";
      yield record;
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof NoteScanError) throw error;
    // `fetch` reports a missing server only as a TypeError.
    throw new NoteScanError(source.local && error instanceof TypeError ? "companion-unavailable" : "connection", { cause: error });
  }
  // Without the last record, the connection was lost. The result must not look complete.
  if (!ended) throw new NoteScanError("connection");
}

export const listNotes = (
  source: NoteSource,
  path: string,
  { requireVault, signal }: { requireVault: boolean; signal: AbortSignal }
): AsyncGenerator<NoteListRecord, void, void> =>
  request(source, "note-list", { path, require_vault: requireVault }, parseListRecord, signal);

export const readNotes = (
  source: NoteSource,
  paths: readonly string[],
  { signal }: { signal: AbortSignal }
): AsyncGenerator<NoteReadRecord, void, void> => request(source, "note-read", { paths }, parseReadRecord, signal);
