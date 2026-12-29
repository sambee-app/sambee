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
  /** Finds the files for a link in double brackets. It lists the vault again if the stored list has no match. */
  "find-linked": { request: NoteLocation & { target: string }; answer: LinkedFiles };
  /** `null` if there is no vault. */
  "suggest-files": { request: NoteLocation & { text: string }; answer: readonly FileSuggestion[] | null };
}

export type NoteIndexQuery = {
  [Type in keyof NoteIndexQueries]: { type: Type; requestId: number } & NoteIndexQueries[Type]["request"];
}[keyof NoteIndexQueries];

export type NoteIndexRequest =
  | { type: "start"; account: string }
  /** Sends the state of the vault around the file, and starts one update if there was none in this session. */
  | ({ type: "watch"; watchId: number } & NoteLocation)
  | { type: "unwatch"; watchId: number }
  /** Sambee saved this note. */
  | ({ type: "saved" } & NoteLocation)
  | { type: "prepared"; prepareId: number; request: { url: string; headers: Record<string, string> } | null }
  | NoteIndexQuery;

export type NoteIndexResponse =
  | { type: "state"; watchId: number; state: NoteIndexState }
  /** Only the page can sign requests. */
  | { type: "prepare"; prepareId: number; connectionId: string; route: NoteScanRoute }
  | { type: "answer"; requestId: number; answer: unknown }
  | { type: "log"; message: string; detail: string };
