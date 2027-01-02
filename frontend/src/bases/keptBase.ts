import { type RefObject, useCallback, useEffect, useEffectEvent, useRef } from "react";
import type { BlockedTransition, NextEntry, ViewerLeaveGuard } from "../hooks/useRoutedViewerEditing";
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

/** What a step to another history entry does to the base in memory. */
export type BaseStepEffect =
  | "none"
  /**
   * The step opens the text of the base. The table returns later, but without the unsaved changes of the view. After a
   * change of the text, they would not fit anymore.
   */
  | "ends-changes"
  | "releases-base";

interface KeptBaseGuardOptions {
  /** The user sees the base, or can return to it. */
  isNeeded: boolean;
  effectOnBase: (base: NoteLocation, next: NextEntry) => BaseStepEffect;
  onGuardChange: (guard: ViewerLeaveGuard | null) => void;
}

/**
 * Asks before the unsaved changes of the base get lost. This can also occur in a note that the base opened.
 *
 * There can be only one guard. So the guard of the open viewer goes to the returned function, and this one asks it last.
 * The user can still stay there. Therefore, the changes end only after all questions.
 */
export function useKeptBaseGuard({ isNeeded, effectOnBase, onGuardChange }: KeptBaseGuardOptions): KeptBaseGuardOptions["onGuardChange"] {
  const viewerGuard = useRef<ViewerLeaveGuard | null>(null);
  const setViewerGuard = useCallback((guard: ViewerLeaveGuard | null) => {
    viewerGuard.current = guard;
  }, []);
  const getEffect = useEffectEvent(effectOnBase);
  useEffect(() => {
    if (!isNeeded) return;
    const effectOf = (next?: NextEntry): BaseStepEffect => {
      if (!kept) return "none";
      return next ? getEffect(kept.location, next) : "releases-base";
    };
    const shouldHandleDraft = (next?: NextEntry): boolean => {
      const effect = effectOf(next);
      if (!kept || effect === "none") return false;
      const { draft } = kept.source;
      // Small changes need no question, but this guard must end them.
      return draft.mustAsk || (effect === "ends-changes" && draft.getState().changes !== null);
    };
    onGuardChange({
      shouldBlock: (next) => shouldHandleDraft(next) || Boolean(viewerGuard.current?.shouldBlock(next)),
      requestLeave: ({ proceed, reset }, next) => {
        const draft = kept && effectOf(next) !== "none" ? kept.source.draft : null;
        const leave: BlockedTransition = {
          proceed: () => {
            draft?.reset();
            proceed();
          },
          reset,
        };
        const leaveViewer = () => {
          if (viewerGuard.current?.shouldBlock(next)) viewerGuard.current.requestLeave(leave, next);
          else leave.proceed();
        };
        if (draft) void draft.ask({ proceed: leaveViewer, reset });
        else leaveViewer();
      },
    });
    return () => onGuardChange(null);
  }, [isNeeded, onGuardChange]);
  return isNeeded ? setViewerGuard : onGuardChange;
}
