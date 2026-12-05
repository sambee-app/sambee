import BugReportOutlinedIcon from "@mui/icons-material/BugReportOutlined";
import DescriptionOutlinedIcon from "@mui/icons-material/DescriptionOutlined";
import ForumOutlinedIcon from "@mui/icons-material/ForumOutlined";
import HelpOutlineIcon from "@mui/icons-material/HelpOutlineOutlined";
import KeyboardIcon from "@mui/icons-material/Keyboard";
import { ListItemIcon, ListItemText, Menu, MenuItem } from "@mui/material";
import { usePillButtonMenu } from "../../hooks/usePillButtonMenu";
import { translate } from "../../i18n";
import { secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { openExternalUrl } from "../../utils/externalLinks";
import { ToolbarIconButton } from "./ToolbarIconButton";

const SAMBEE_ISSUES_URL = "https://github.com/sambee-app/sambee/issues";
const SAMBEE_DISCUSSIONS_URL = "https://github.com/sambee-app/sambee/discussions";

export function getHelpMenuActions(onOpenHelp: (() => void) | undefined, onOpenDocumentation: () => void) {
  return (
    [
      ...(onOpenHelp ? [{ id: "keyboardShortcuts", icon: <KeyboardIcon fontSize="small" />, onClick: onOpenHelp } as const] : []),
      { id: "documentation", icon: <DescriptionOutlinedIcon fontSize="small" />, onClick: onOpenDocumentation },
      { id: "issues", icon: <BugReportOutlinedIcon fontSize="small" />, onClick: () => openExternalUrl(SAMBEE_ISSUES_URL) },
      { id: "discussions", icon: <ForumOutlinedIcon fontSize="small" />, onClick: () => openExternalUrl(SAMBEE_DISCUSSIONS_URL) },
    ] as const
  ).map((action) => ({ ...action, label: translate(`fileBrowser.chrome.helpMenu.${action.id}`) }));
}

interface HelpMenuProps {
  onOpenHelp: () => void;
  onOpenDocumentation: () => void;
  onEscape?: () => void;
  tabIndex?: number;
  menuId: string;
}

export function HelpMenu({ onOpenHelp, onOpenDocumentation, onEscape, tabIndex, menuId }: HelpMenuProps) {
  const { anchorEl, open, handleClick, handleKeyDown, handleKeyUp, handleClose } = usePillButtonMenu(onEscape);

  return (
    <>
      <ToolbarIconButton
        label={translate("fileBrowser.chrome.toolbar.help")}
        tooltip={translate("fileBrowser.chrome.toolbar.help")}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        tabIndex={tabIndex}
        ariaControls={open ? menuId : undefined}
        ariaExpanded={open}
        ariaHaspopup="menu"
      >
        <HelpOutlineIcon />
      </ToolbarIconButton>
      <Menu
        id={menuId}
        anchorEl={anchorEl}
        open={open}
        onClose={handleClose}
        disableRestoreFocus
        anchorOrigin={{
          vertical: "bottom",
          horizontal: "right",
        }}
        transformOrigin={{
          vertical: "top",
          horizontal: "right",
        }}
        slotProps={{
          list: {
            role: "menu",
          },
          paper: {
            sx: secondaryToolbarMenuPaperSx,
          },
        }}
      >
        {getHelpMenuActions(onOpenHelp, onOpenDocumentation).map(({ id, icon, label, onClick }) => (
          <MenuItem
            key={id}
            onClick={() => {
              handleClose();
              onClick();
            }}
          >
            <ListItemIcon>{icon}</ListItemIcon>
            <ListItemText primary={label} />
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}
