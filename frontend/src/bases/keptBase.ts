import type { RefObject } from "react";
import type { NoteLocation } from "./noteIndexProtocol";
import type { NotesBaseSource } from "./notesBaseSource";
import type { BaseViewMemory } from "./ui/BaseView";

/** The data of a base, and what the user sees in its table. */
export interface KeptBase {
  location: NoteLocation;
  source: NotesBaseSource;
  view: RefObject<BaseViewMemory | null>;
}

/** This module has no other code, because the file browser loads it before the first base opens. */
let kept: KeptBase | null = null;

/**
 * Returns the base that is in memory, or creates it. It stays there while the user reads a note from it or its text, so
 * that the return shows the same table immediately. There is only one base at a time.
 */
export function keepBase(location: NoteLocation, createSource: () => NotesBaseSource): KeptBase {
  if (kept?.location.connectionId === location.connectionId && kept.location.path === location.path) return kept;
  releaseBase();
  kept = { location, source: createSource(), view: { current: null } };
  return kept;
}

/** The user cannot return to the base now. */
export function releaseBase(): void {
  kept?.source.dispose();
  kept = null;
}
