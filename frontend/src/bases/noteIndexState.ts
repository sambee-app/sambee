import type { TagCount } from "./tagSuggestions";

/** Why the notes of a folder are not available, or not all of them. */
export const NOTE_INDEX_PROBLEMS = [
  "no-vault",
  "access-denied",
  "access-lost",
  "not-found",
  "companion-update",
  "platform-unsupported",
  "companion-unavailable",
  "too-many-files",
  "too-many-notes",
  "time-limit",
  "connection",
] as const;
export type NoteIndexProblem = (typeof NOTE_INDEX_PROBLEMS)[number];

export interface NoteIndexState {
  /** `idle`: nothing was requested yet. `ready`: the last update is complete, or `problem` says why not. */
  phase: "idle" | "listing" | "reading" | "ready";
  /** From the last complete or partial result. They stay visible during an update. */
  tags: readonly TagCount[];
  /** Notes that this update already read. */
  read: number;
  /** Notes that this update must read. */
  total: number;
  problem: NoteIndexProblem | null;
}

export const EMPTY_NOTE_INDEX: NoteIndexState = { phase: "idle", tags: [], read: 0, total: 0, problem: null };
