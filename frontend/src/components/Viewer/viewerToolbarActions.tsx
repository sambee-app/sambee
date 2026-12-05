import { DescriptionOutlined, Edit, HelpOutlined, Notes, Print, Save } from "@mui/icons-material";
import { CircularProgress } from "@mui/material";
import { COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import { withShortcut } from "../../hooks/useKeyboardShortcuts";
import { translate } from "../../i18n";
import { getHelpMenuActions } from "../FileBrowser/HelpMenu";
import type { ViewerToolbarAction } from "./ViewerControls";

interface CommonViewerToolbarActionOptions {
  onClick: () => void;
  isMobile: boolean;
  disabled?: boolean;
  id?: string;
}

function getToolbarIconFontSize(isMobile: boolean): "small" | "medium" {
  return isMobile ? "small" : "medium";
}

function createIconToolbarAction({
  id,
  label,
  icon,
  onClick,
  disabled,
  title,
  placement,
}: {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  placement?: "save";
}): ViewerToolbarAction {
  return {
    id,
    kind: "icon",
    label,
    icon,
    onClick,
    disabled,
    title,
    placement,
  };
}

export function createEditToolbarAction({
  onClick,
  isMobile,
  disabled,
  id = "edit",
}: CommonViewerToolbarActionOptions): ViewerToolbarAction {
  return createIconToolbarAction({
    id,
    label: translate("common.actions.edit"),
    icon: <Edit fontSize={getToolbarIconFontSize(isMobile)} />,
    onClick,
    disabled,
    title: withShortcut(COMMON_SHORTCUTS.EDIT),
  });
}

export function createSaveToolbarAction({
  onClick,
  isMobile,
  disabled,
  id = "save",
}: CommonViewerToolbarActionOptions): ViewerToolbarAction {
  return createIconToolbarAction({
    id,
    label: translate("common.actions.save"),
    icon: <Save fontSize={getToolbarIconFontSize(isMobile)} />,
    onClick,
    disabled,
    title: withShortcut(COMMON_SHORTCUTS.SAVE),
    placement: "save",
  });
}

export function createPrintToolbarAction({
  onClick,
  isMobile,
  disabled,
  id = "print",
}: CommonViewerToolbarActionOptions): ViewerToolbarAction {
  return createIconToolbarAction({
    id,
    label: translate("common.actions.print"),
    icon: <Print fontSize={getToolbarIconFontSize(isMobile)} />,
    onClick,
    disabled,
    title: translate("viewer.printTitle"),
  });
}

export function createViewerHelpAction(onClick: () => void): ViewerToolbarAction {
  return {
    id: "help",
    kind: "icon",
    icon: <HelpOutlined fontSize="small" />,
    label: translate("fileBrowser.chrome.helpMenu.keyboardShortcuts"),
    opens: "dialog",
    onClick,
  };
}

export function createEditorHelpActions(onOpenHelp: () => void, onOpenDocumentation: () => void): ViewerToolbarAction[] {
  return getHelpMenuActions(onOpenHelp, onOpenDocumentation).map(({ id, label, icon, onClick }) => ({
    id,
    label,
    kind: "icon",
    icon,
    onClick,
    opens: id === "keyboardShortcuts" ? "dialog" : undefined,
  }));
}

export function createViewerShareActions({
  onFile,
  onText,
  fileDisabled,
  filePreparing,
  textDisabled,
  disabled,
}: {
  onFile: () => void;
  onText: () => void;
  fileDisabled: boolean;
  filePreparing: boolean;
  textDisabled: boolean;
  disabled: boolean;
}): ViewerToolbarAction[] {
  return [
    {
      id: "share-file",
      kind: "icon",
      label: translate("viewer.share.asFile"),
      icon: filePreparing ? (
        <CircularProgress size={20} aria-label={translate("viewer.share.preparing")} />
      ) : (
        <DescriptionOutlined fontSize="small" />
      ),
      onClick: onFile,
      busy: filePreparing,
      disabled: disabled || fileDisabled,
    },
    {
      id: "share-text",
      kind: "icon",
      label: translate("viewer.share.asText"),
      icon: <Notes fontSize="small" />,
      onClick: onText,
      disabled: disabled || textDisabled,
    },
  ];
}
