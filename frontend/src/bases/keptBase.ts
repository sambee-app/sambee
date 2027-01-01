import { type RefObject, useCallback, useEffect, useEffectEvent, useRef } from "react";
import type { NextEntry, ViewerLeaveGuard } from "../hooks/useRoutedViewerEditing";
import type { NoteLocation } from "./noteIndexProtocol";
import type { NotesBaseSource } from "./notesBaseSource";
import type { BaseViewMemory } from "./ui/BaseView";

/** The data of a base with its unsaved changes, and what the user sees in its table. */
export interface KeptBase {
  location: NoteLocation;
  source: NotesBaseSource;
  view: RefObject<BaseViewMemory | null>;
}

/** This module loads no other code of a base, because the file browser needs it before the first base opens. */
let kept: KeptBase | null = null;

/** The browser asks the user. The page cannot use its own question here. */
function warnBeforeUnload(event: BeforeUnloadEvent): void {
  if (kept?.source.draft.mustAsk) event.preventDefault();
}

/**
 * Returns the base that is in memory, or creates it. It stays there while the user reads a note from it or its text, so
 * that the return shows the same table immediately. There is only one base at a time.
 */
export function keepBase(location: NoteLocation, createSource: () => NotesBaseSource): KeptBase {
  if (kept?.location.connectionId === location.connectionId && kept.location.path === location.path) return kept;
  releaseBase();
  kept = { location, source: createSource(), view: { current: null } };
  window.addEventListener("beforeunload", warnBeforeUnload);
  return kept;
}

/** The user cannot return to the base now. */
export function releaseBase(): void {
  window.removeEventListener("beforeunload", warnBeforeUnload);
  kept?.source.dispose();
  kept = null;
}

/** The base in memory, for the question about its unsaved changes. */
export const keptBase = (): KeptBase | null => kept;

interface KeptBaseGuardOptions {
  /** The user sees the base, or can return to it. */
  isNeeded: boolean;
  /** True if the base stays in memory after this step. */
  keepsBase: (base: NoteLocation, next: NextEntry) => boolean;
  onGuardChange: (guard: ViewerLeaveGuard | null) => void;
}

/**
 * Asks before the base and its unsaved changes leave the memory. This can also occur in a note that the base opened.
 *
 * There can be only one guard. So the guard of the open viewer goes to the returned function, and this one asks it last.
 */
export function useKeptBaseGuard({ isNeeded, keepsBase, onGuardChange }: KeptBaseGuardOptions): KeptBaseGuardOptions["onGuardChange"] {
  const viewerGuard = useRef<ViewerLeaveGuard | null>(null);
  const setViewerGuard = useCallback((guard: ViewerLeaveGuard | null) => {
    viewerGuard.current = guard;
  }, []);
  const staysInMemory = useEffectEvent(keepsBase);
  useEffect(() => {
    if (!isNeeded) return;
    const mustAsk = (next?: NextEntry): boolean => {
      if (!kept?.source.draft.mustAsk) return false;
      return !next || !staysInMemory(kept.location, next);
    };
    onGuardChange({
      shouldBlock: (next) => mustAsk(next) || Boolean(viewerGuard.current?.shouldBlock(next)),
      requestLeave: (transition, next) => {
        const leaveViewer = () => {
          if (viewerGuard.current?.shouldBlock(next)) viewerGuard.current.requestLeave(transition, next);
          else transition.proceed();
        };
        if (kept && mustAsk(next)) void kept.source.draft.ask({ proceed: leaveViewer, reset: transition.reset });
        else leaveViewer();
      },
    });
    return () => onGuardChange(null);
  }, [isNeeded, onGuardChange]);
  return isNeeded ? setViewerGuard : onGuardChange;
}
