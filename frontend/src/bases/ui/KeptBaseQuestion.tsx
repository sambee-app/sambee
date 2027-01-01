import type { KeptBase } from "../keptBase";
import { baseTitle } from "../noteFiles";
import { BaseDraftDialogs } from "./BaseDraftDialogs";
import { useBaseDraft } from "./useBaseDraft";

interface KeptBaseQuestionProps {
  base: KeptBase;
}

/**
 * For a note that a base opened: asks about the unsaved changes of the base if the user does not return to it. Until then,
 * the note shows nothing about the base, because the user works with another file.
 */
export default function KeptBaseQuestion({ base: { source, location } }: KeptBaseQuestionProps) {
  const { isAsking } = useBaseDraft(source.draft);
  return isAsking ? <BaseDraftDialogs draft={source.draft} title={baseTitle(location.path)} /> : null;
}
