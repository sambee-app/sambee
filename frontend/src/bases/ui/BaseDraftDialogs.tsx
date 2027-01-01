import { useTranslation } from "react-i18next";
import { FileConflictDialog, UnsavedChangesDialog } from "../../components/Viewer/ViewerEditDialogs";
import type { BaseDraft } from "../baseDraft";
import { describeBaseSaveProblem } from "./baseText";
import { useBaseDraft } from "./useBaseDraft";

interface BaseDraftDialogsProps {
  draft: BaseDraft;
  /** The name of the base. */
  title: string;
  /** The dialog is gone. */
  onClosed?: () => void;
}

/** Asks before unsaved changes of a base get lost, and which version to keep if another program changed the base. */
export function BaseDraftDialogs({ draft, title, onClosed }: BaseDraftDialogsProps) {
  const { t } = useTranslation();
  const { canSave, hasConflict, isAsking, isSaving, problem } = useBaseDraft(draft);
  return (
    <>
      <UnsavedChangesDialog
        // The user decides about the conflict first.
        open={isAsking && !hasConflict}
        description={t("bases.draft.question", { name: title })}
        isSaving={isSaving}
        canSave={canSave}
        error={problem && describeBaseSaveProblem(t, problem)}
        lockNotice={null}
        onCancel={() => draft.cancel()}
        onDiscard={() => draft.discard()}
        onSave={() => void draft.saveAndProceed()}
        onTransitionExited={onClosed}
      />
      <FileConflictDialog
        open={hasConflict}
        description={t("bases.draft.conflict", { name: title })}
        onUseSavedFile={() => draft.acceptSavedFile()}
        onKeepDraft={() => draft.keepDraft()}
        onTransitionExited={onClosed}
      />
    </>
  );
}
