import SettingsIcon from "@mui/icons-material/Settings";
import { Box, useTheme } from "@mui/material";
import { BROWSER_SHORTCUTS } from "../../config/keyboardShortcuts";
import type { CompanionNativeEditDisplayStatus } from "../../hooks/useCompanionNativeEditStatus";
import { withShortcut } from "../../hooks/useKeyboardShortcuts";
import { translate } from "../../i18n";
import type { AggregateHealthSeverity } from "../../types";
import { createEscapeHandler } from "../../utils/keyboardUtils";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import { HealthMonitorIcon } from "../HealthMonitoring/HealthStatusIcon";
import { CompanionStatusIcon } from "./CompanionStatusIcon";
import { HelpMenu } from "./HelpMenu";
import { ToolbarIconButton } from "./ToolbarIconButton";

export interface ToolbarSystemHealthAction {
  visible: boolean;
  checkingVisibility?: boolean;
  severity: AggregateHealthSeverity;
  headline: string;
  onOpen: () => void;
}

export interface ToolbarCompanionStatusAction {
  status: CompanionNativeEditDisplayStatus;
  headline: string;
  activeEditCount: number | null;
  onOpen: (restoreFocusEl: HTMLElement) => void;
}

const MAX_VISIBLE_ACTIVE_EDITS = 99;

//
// DesktopToolbarActions
//

interface DesktopToolbarActionsProps {
  onOpenHelp: () => void;
  onOpenDocumentation: () => void;
  onOpenSettings: () => void;
  companionStatus?: ToolbarCompanionStatusAction;
  systemHealth?: ToolbarSystemHealthAction;
  /** Called when ESC is pressed on the settings button */
  onEscape?: () => void;
  /** Remove from Tab order (dual-pane mode uses Tab for pane switching) */
  disableTabFocus?: boolean;
}

export function DesktopToolbarActions({
  onOpenHelp,
  onOpenDocumentation,
  onOpenSettings,
  companionStatus,
  systemHealth,
  onEscape,
  disableTabFocus,
}: DesktopToolbarActionsProps) {
  const { healthIndicator } = useTheme().palette;
  const healthPaint = systemHealth?.visible && systemHealth.severity !== "ok" ? healthIndicator?.[systemHealth.severity] : undefined;
  const healthStatusText = systemHealth ? translate(`systemHealth.statuses.${systemHealth.severity}`) : "";
  const healthLabel = systemHealth?.checkingVisibility
    ? translate("systemHealth.overview.checking")
    : systemHealth?.visible
      ? translate("fileBrowser.chrome.toolbar.systemHealthTooltip", {
          status: healthStatusText,
          headline: systemHealth.headline,
        })
      : "";
  const syncStatus = companionStatus?.status;
  const isRoutineSyncStatus = syncStatus === "ready" || syncStatus === "watching" || syncStatus === "waiting" || syncStatus === "syncing";
  const activeEditCount = isRoutineSyncStatus || syncStatus === "needs_attention" ? (companionStatus?.activeEditCount ?? null) : null;
  const showCount = isRoutineSyncStatus && activeEditCount !== null && activeEditCount > 0;
  let companionLabel = "";
  if (companionStatus) {
    companionLabel = translate("fileBrowser.companionStatus.toolbarTooltip", {
      status: translate(`fileBrowser.companionStatus.statuses.${companionStatus.status}`),
      headline: companionStatus.headline,
    });
    if (activeEditCount !== null) {
      companionLabel += ` ${translate("fileBrowser.companionStatus.toolbarActiveEditCount", {
        count: activeEditCount,
        total: formatLocalizedNumber(activeEditCount),
      })}`;
    }
  }
  const companionAttention =
    companionStatus?.status === "needs_attention"
      ? "error"
      : companionStatus?.status === "pairing_required" ||
          companionStatus?.status === "update_required" ||
          companionStatus?.status === "unreachable" ||
          companionStatus?.status === "unavailable"
        ? "warning"
        : undefined;
  const companionPaint = companionAttention ? healthIndicator?.[companionAttention] : undefined;

  return (
    <Box sx={{ display: "flex", alignItems: "center", gap: 0.5 }}>
      <HelpMenu
        menuId="help-menu"
        onOpenHelp={onOpenHelp}
        onOpenDocumentation={onOpenDocumentation}
        onEscape={onEscape}
        tabIndex={disableTabFocus ? -1 : undefined}
      />
      <ToolbarIconButton
        label={translate("fileBrowser.chrome.toolbar.openSettings")}
        tooltip={withShortcut(BROWSER_SHORTCUTS.OPEN_SETTINGS)}
        onClick={onOpenSettings}
        onKeyDown={createEscapeHandler(onEscape)}
        tabIndex={disableTabFocus ? -1 : undefined}
      >
        <SettingsIcon />
      </ToolbarIconButton>
      {companionStatus && (
        <ToolbarIconButton
          label={companionLabel}
          tooltip={companionLabel}
          onClick={(event) => companionStatus.onOpen(event.currentTarget)}
          onKeyDown={createEscapeHandler(onEscape)}
          tabIndex={disableTabFocus ? -1 : undefined}
          sx={
            companionPaint && {
              bgcolor: companionPaint.background,
              color: companionPaint.foreground,
              "&:hover": {
                bgcolor: companionPaint.hoverBackground,
                "@media (hover: none)": { bgcolor: companionPaint.background },
              },
            }
          }
        >
          <CompanionStatusIcon status={companionStatus.status} showStatusBadge={!showCount} />
          {showCount && (
            <Box
              component="span"
              aria-hidden="true"
              sx={{
                position: "absolute",
                insetBlockEnd: 2,
                insetInlineEnd: 0,
                display: "grid",
                placeItems: "center",
                minWidth: "1.5em",
                minHeight: "1.5em",
                px: 0.375,
                borderRadius: "1em",
                border: 1,
                borderColor: "divider",
                bgcolor: "background.paper",
                color: "text.primary",
                fontSize: "0.6875rem",
                fontWeight: 700,
                fontVariantNumeric: "tabular-nums",
                lineHeight: 1,
                whiteSpace: "nowrap",
                pointerEvents: "none",
              }}
            >
              <bdi dir="ltr">
                {activeEditCount > MAX_VISIBLE_ACTIVE_EDITS
                  ? `${formatLocalizedNumber(MAX_VISIBLE_ACTIVE_EDITS)}+`
                  : formatLocalizedNumber(activeEditCount)}
              </bdi>
            </Box>
          )}
        </ToolbarIconButton>
      )}
      {systemHealth && (systemHealth.visible || systemHealth.checkingVisibility) && (
        <ToolbarIconButton
          label={healthLabel}
          tooltip={healthLabel}
          onClick={systemHealth.onOpen}
          onKeyDown={createEscapeHandler(onEscape)}
          tabIndex={disableTabFocus ? -1 : undefined}
          disabled={systemHealth.checkingVisibility}
          sx={
            healthPaint && {
              bgcolor: healthPaint.background,
              color: healthPaint.foreground,
              "&:hover": {
                bgcolor: healthPaint.hoverBackground,
                "@media (hover: none)": { bgcolor: healthPaint.background },
              },
            }
          }
        >
          <HealthMonitorIcon status={systemHealth.severity} />
        </ToolbarIconButton>
      )}
    </Box>
  );
}
