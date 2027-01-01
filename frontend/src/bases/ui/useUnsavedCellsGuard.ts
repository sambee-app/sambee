import { useEffect, useRef, useState } from "react";
import type { BlockedTransition, ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import type { NotesBaseSource } from "../notesBaseSource";

/**
 * Leaves the base only after all saves ended, because a value that is not in a note would be lost. If a save failed, the
 * user must decide. `failedCount` is the number of these cells, or 0 if there is no question.
 */
export function useUnsavedCellsGuard(source: NotesBaseSource, onGuardChange: ViewerNavigation["onGuardChange"] | undefined) {
  const [failedCount, setFailedCount] = useState(0);
  const transition = useRef<BlockedTransition | null>(null);

  useEffect(() => {
    if (!onGuardChange) return;
    const leave = async (requested: BlockedTransition) => {
      transition.current = requested;
      await source.savesSettled();
      // Another request can replace this one while it waits.
      if (transition.current !== requested) return;
      if (source.failedEdits > 0) {
        setFailedCount(source.failedEdits);
        return;
      }
      transition.current = null;
      requested.proceed();
    };
    onGuardChange({
      shouldBlock: () => source.hasUnsavedCells,
      requestLeave: (requested) => void leave(requested),
    });
    return () => {
      transition.current = null;
      onGuardChange(null);
    };
  }, [source, onGuardChange]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (source.hasUnsavedCells) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [source]);

  const answer = (action: (requested: BlockedTransition) => void) => () => {
    setFailedCount(0);
    if (transition.current) action(transition.current);
    transition.current = null;
  };
  return {
    failedCount,
    stay: answer(({ reset }) => reset()),
    discardAndLeave: answer(({ proceed }) => {
      source.discardFailedEdits();
      proceed();
    }),
  };
}
