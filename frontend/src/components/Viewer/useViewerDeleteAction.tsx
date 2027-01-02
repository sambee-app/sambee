import DeleteIcon from "@mui/icons-material/Delete";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import { formatShortcut } from "../../hooks/useKeyboardShortcuts";
import type { ViewerToolbarAction } from "./ViewerControls";

export function useViewerDeleteAction(onDeleteRequest?: () => void, reserveAction = false) {
  const { t } = useTranslation();
  const label = t("fileBrowser.confirmDelete.titleFile");
  return useMemo(() => {
    if (!onDeleteRequest && !reserveAction) return null;
    const handler = () => onDeleteRequest?.();
    const shortcut = { ...VIEWER_SHORTCUTS.DELETE_FILE, description: label, handler, enabled: Boolean(onDeleteRequest) };
    const action: ViewerToolbarAction = {
      id: shortcut.id,
      kind: "icon",
      icon: <DeleteIcon />,
      label,
      shortcut: formatShortcut(shortcut),
      placement: "delete",
      opens: "dialog",
      disabled: !onDeleteRequest,
      onClick: handler,
    };
    return { action, shortcut };
  }, [label, onDeleteRequest, reserveAction]);
}
