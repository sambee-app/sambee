import type { BaseSessionRequest, BaseSessionResponse, UnsavedCell } from "./baseSession";
import type { FileSuggestion } from "./noteFiles";
import type { NoteIndexProblem, NoteIndexState } from "./noteIndexState";
import type { NoteScanRoute } from "./noteScan";

/** A file whose vault or folder is of interest. */
export interface NoteLocation {
  connectionId: string;
  path: string;
}

export type LinkedFiles =
  { status: "found"; paths: readonly string[] } | { status: "none"; vault: boolean } | { status: "failed"; problem: NoteIndexProblem };

/** Questions with one answer. */
export interface NoteIndexQueries {
  /**
   * Finds the files for a link in the stored list of the vault, without a request to the server. The candidates are exact
   * paths in the order of the search. If `target` is a path from the root of the vault, this file goes before them.
   * `null` if the list has no match.
   */
  "find-known": {
    request: NoteLocation & { target: string | null; candidates: readonly string[] };
    answer: readonly string[] | null;
  };
  /**
   * Finds the files for a link in double brackets. It lists the vault again if the stored list has no match, or if a file
   * from this list is missing now. Requests that arrive together share one listing.
   */
  "find-linked": { request: NoteLocation & { target: string; missing?: string }; answer: LinkedFiles };
  /** `null` if there is no vault. */
  "suggest-files": { request: NoteLocation & { text: string }; answer: readonly FileSuggestion[] | null };
  /** Files for a link in a cell. The base can also belong to a folder without a vault. */
  "suggest-base-files": { request: { baseId: number; rowId: string; text: string }; answer: readonly FileSuggestion[] | null };
  /** The names of the properties that a base can show, with the most common ones first. */
  "base-property-names": { request: { baseId: number }; answer: readonly string[] | null };
}

export type NoteIndexQuery = {
  [Type in keyof NoteIndexQueries]: { type: Type; requestId: number } & NoteIndexQueries[Type]["request"];
}[keyof NoteIndexQueries];

/**
 * `changed` lists all files, and reads new and changed notes. `all` reads all notes again. `none` uses the notes in memory,
 * because only the text of the base can be different.
 */
export type NoteUpdate = "changed" | "all" | "none";

/** `text` is the content of the `.base` file. */
export interface OpenBase extends NoteLocation {
  text: string;
  locale: string;
  update: NoteUpdate;
  /** Values from a worker that stopped before they were saved. */
  unsaved: readonly UnsavedCell[];
}

export type NoteIndexRequest =
  | { type: "start"; account: string }
  /** Sends the state of the vault around the file, and starts one update if there was none in this session. */
  | ({ type: "watch"; watchId: number } & NoteLocation)
  | { type: "unwatch"; watchId: number }
  /** Sambee saved or deleted this note. */
  | ({ type: "note-changed" } & NoteLocation)
  /** Opens a base, or updates an open one. */
  | ({ type: "open-base"; baseId: number } & OpenBase)
  | { type: "base"; baseId: number; request: BaseSessionRequest }
  | { type: "close-base"; baseId: number }
  | { type: "prepared"; prepareId: number; request: { url: string; headers: Record<string, string> } | null }
  | NoteIndexQuery;

export type NoteIndexResponse =
  /** The answer to `start`. It shows that the browser runs the worker. */
  | { type: "ready" }
  | { type: "state"; watchId: number; state: NoteIndexState }
  | { type: "base"; baseId: number; response: BaseSessionResponse }
  /** Only the page can sign requests. */
  | { type: "prepare"; prepareId: number; connectionId: string; route: NoteScanRoute }
  | { type: "answer"; requestId: number; answer: unknown }
  | { type: "log"; message: string; detail: string };
