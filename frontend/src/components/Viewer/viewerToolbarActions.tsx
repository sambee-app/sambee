import { DescriptionOutlined, Edit, Keyboard, Notes, Print, Save } from "@mui/icons-material";
import { CircularProgress } from "@mui/material";
import { COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import { formatShortcut, withShortcut, withShortcutLabel } from "../../hooks/useKeyboardShortcuts";
import { translate } from "../../i18n";
import { ToolbarIconButton } from "../FileBrowser/ToolbarIconButton";
import type { ViewerToolbarAction } from "./ViewerControls";

interface CommonViewerToolbarActionOptions {
  onClick: () => void;
  isMobile: boolean;
  disabled?: boolean;
  busy?: boolean;
  id?: string;
}

/** The tooltip of a button for the action. */
export const toolbarActionTooltip = ({ title, label, shortcut }: Pick<ViewerToolbarAction, "title" | "label" | "shortcut">): string =>
  title ?? withShortcutLabel(label, shortcut);

export function EditorShortcutsButton({ onClick, shortcut }: { onClick: () => void; shortcut: Parameters<typeof withShortcut>[0] }) {
  const label = translate("fileBrowser.chrome.helpMenu.keyboardShortcuts");
  return (
    <ToolbarIconButton label={label} tooltip={withShortcut({ ...shortcut, description: label })} onClick={onClick} ariaHaspopup="dialog">
      <Keyboard />
    </ToolbarIconButton>
  );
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
  busy,
  title,
  shortcut,
  placement,
}: {
  id: string;
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  shortcut?: string;
  placement?: "save";
}): ViewerToolbarAction {
  return {
    id,
    kind: "icon",
    label,
    icon,
    onClick,
    disabled,
    busy,
    title,
    shortcut,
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
    shortcut: formatShortcut(COMMON_SHORTCUTS.EDIT),
  });
}

export function createSaveToolbarAction({
  onClick,
  isMobile,
  disabled,
  busy,
  id = "save",
}: CommonViewerToolbarActionOptions): ViewerToolbarAction {
  return createIconToolbarAction({
    id,
    label: translate("common.actions.save"),
    icon: <Save fontSize={getToolbarIconFontSize(isMobile)} />,
    onClick,
    disabled,
    busy,
    shortcut: formatShortcut(COMMON_SHORTCUTS.SAVE),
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
