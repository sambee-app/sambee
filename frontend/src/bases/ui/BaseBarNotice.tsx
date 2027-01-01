import { Box, Button, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import type { CellId } from "../protocol";
import type { CellFormatter } from "../values";
import { barTextButtonSx } from "./BaseBarControls";
import { describeSaveProblem } from "./baseText";
import type { UnsavedEdit } from "./useBaseData";

export interface BarAction {
  id: string;
  label: string;
  onClick: () => void;
}

interface BaseBarNoticeProps {
  role: "alert" | "status";
  message: string;
  actions: readonly BarAction[];
  /** The notice has its own line on narrow screens, because the text does not fit next to the other controls. */
  isPhone: boolean;
  isTouch: boolean;
}

/** A message with its actions in the bar above the table. */
export function BaseBarNotice({ role, message, actions, isPhone, isTouch }: BaseBarNoticeProps) {
  return (
    <Box
      sx={{
        display: "flex",
        alignItems: "center",
        flexWrap: isPhone ? "wrap" : "nowrap",
        gap: 0.5,
        minWidth: 0,
        ...(isPhone && role === "alert" ? { order: 1, flex: "1 0 100%", pb: 0.5 } : { flexShrink: role === "alert" ? 1 : 0 }),
      }}
    >
      <Typography
        role={role}
        variant="body2"
        noWrap={!isPhone}
        title={isPhone ? undefined : message}
        sx={{ minWidth: 0, overflowWrap: "anywhere", mr: 0.5 }}
      >
        {message}
      </Typography>
      {actions.map(({ id, label, onClick }) => (
        <Button
          key={id}
          size="small"
          color="inherit"
          variant="outlined"
          onClick={onClick}
          sx={{ flexShrink: 0, ...barTextButtonSx(isTouch) }}
        >
          {label}
        </Button>
      ))}
    </Box>
  );
}

interface BaseSaveNoticeProps {
  /** Cells that are not saved, in the order of the edits. */
  failed: readonly UnsavedEdit[];
  format: CellFormatter;
  isPhone: boolean;
  isTouch: boolean;
  /** `replace` also overwrites a value that another program wrote. */
  onRetry: (cells: readonly CellId[], replace: boolean) => void;
  onDiscard: (cell: CellId) => void;
  onOpenNote: (path: string) => void;
}

/** Explains why the last cell was not saved, and offers the actions that can solve this problem. */
export function BaseSaveNotice({ failed, format, isPhone, isTouch, onRetry, onDiscard, onOpenNote }: BaseSaveNoticeProps) {
  const { t } = useTranslation();
  const last = failed.at(-1);
  if (!last?.problem) return null;
  const { problem } = last;
  // A lost connection usually concerns several cells.
  const sameProblem = failed.filter((edit) => edit.problem?.kind === problem.kind);
  const discard: BarAction = { id: "discard", label: t("common.actions.discard"), onClick: () => onDiscard(last) };
  const actions: BarAction[] = [];
  switch (problem.kind) {
    case "locked":
    case "connection":
    case "conflict":
      actions.push({ id: "retry", label: t("common.actions.retry"), onClick: () => onRetry(sameProblem, false) }, discard);
      break;
    case "changed":
      actions.push(
        { id: "saved", label: t("bases.actions.useSavedValue"), onClick: () => onDiscard(last) },
        { id: "mine", label: t("bases.actions.keepMine"), onClick: () => onRetry([last], true) }
      );
      break;
    case "layout":
      actions.push({ id: "open", label: t("bases.actions.openNote"), onClick: () => onOpenNote(last.rowId) }, discard);
      break;
    default:
      actions.push(discard);
  }
  const more = failed.length - 1;
  const message = [
    t("bases.edit.notSaved", { column: last.columnLabel }),
    describeSaveProblem(t, format, last, problem),
    more > 0 && t("bases.edit.moreFailed", { count: more }),
  ]
    .filter(Boolean)
    .join(" ");
  return <BaseBarNotice role="alert" message={message} actions={actions} isPhone={isPhone} isTouch={isTouch} />;
}
