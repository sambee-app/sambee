import SettingsIcon from "@mui/icons-material/Settings";
import { Box, getContrastRatio, type Theme, useTheme } from "@mui/material";
import { BROWSER_SHORTCUTS } from "../../config/keyboardShortcuts";
import type { CompanionNativeEditDisplayStatus } from "../../hooks/useCompanionNativeEditStatus";
import { withShortcut } from "../../hooks/useKeyboardShortcuts";
import { translate } from "../../i18n";
import type { AggregateHealthSeverity } from "../../types";
import { createEscapeHandler } from "../../utils/keyboardUtils";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import { HealthMonitorIcon } from "../HealthMonitoring/HealthStatusIcon";
import { CompanionStatusIcon, canRenderVectorCount, TOOLBAR_ICON_CANVAS_SIZE_PX } from "./CompanionStatusIcon";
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
  pendingSyncCount: number | null;
  onOpen: () => void;
}

const MAX_VISIBLE_PENDING_SYNCS = 99;
const MIN_BADGE_TEXT_CONTRAST = 4.5;
const FALLBACK_DARK_BADGE_INK = "#1F262B";
const EXTERNAL_COUNT_BADGE_HEIGHT_PX = 15;
const EXTERNAL_COUNT_BADGE_INSET_BLOCK_END_PX = 7.5;
const EXTERNAL_COUNT_BADGE_INSET_INLINE_END_PX = 6.5;
const EXTERNAL_COUNT_OCTAGON_CLIP_PATH =
  "polygon(4px 0, calc(100% - 4px) 0, 100% 4px, 100% calc(100% - 4px), calc(100% - 4px) 100%, 4px 100%, 0 calc(100% - 4px), 0 4px)";

function resolveCompanionBadgeColors(
  theme: Theme,
  attentionPaint?: { background: string; foreground: string }
): { fill: string; foreground: string } {
  if (attentionPaint) {
    return { fill: attentionPaint.foreground, foreground: attentionPaint.background };
  }
  const fill = theme.palette.appBar?.text ?? theme.palette.text.primary;
  const white = theme.palette.common.white;
  const darkCandidate = theme.palette.mode === "dark" ? theme.palette.background.default : FALLBACK_DARK_BADGE_INK;
  if (getContrastRatio(white, fill) >= getContrastRatio(darkCandidate, fill)) {
    return { fill, foreground: white };
  }
  return {
    fill,
    foreground: getContrastRatio(darkCandidate, fill) >= MIN_BADGE_TEXT_CONTRAST ? darkCandidate : theme.palette.common.black,
  };
}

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
  const theme = useTheme();
  const { healthIndicator } = theme.palette;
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
  const isSyncCountStatus =
    syncStatus === "ready" ||
    syncStatus === "watching" ||
    syncStatus === "waiting" ||
    syncStatus === "syncing" ||
    syncStatus === "needs_attention";
  const pendingSyncCount = isSyncCountStatus ? (companionStatus?.pendingSyncCount ?? null) : null;
  const showCount = pendingSyncCount !== null && pendingSyncCount > 0;
  const visibleCountLabel = showCount
    ? pendingSyncCount > MAX_VISIBLE_PENDING_SYNCS
      ? `${formatLocalizedNumber(MAX_VISIBLE_PENDING_SYNCS)}+`
      : formatLocalizedNumber(pendingSyncCount)
    : null;
  const usesExternalCountPill = visibleCountLabel !== null && !canRenderVectorCount(visibleCountLabel);
  let companionLabel = "";
  if (companionStatus) {
    companionLabel = translate("fileBrowser.companionStatus.toolbarTooltip", {
      status: translate(`fileBrowser.companionStatus.statuses.${companionStatus.status}`),
      headline: companionStatus.headline,
    });
    if (pendingSyncCount !== null) {
      companionLabel += ` ${translate("fileBrowser.companionStatus.toolbarPendingSyncCount", {
        count: pendingSyncCount,
        total: formatLocalizedNumber(pendingSyncCount),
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
  const companionBadgeColors = resolveCompanionBadgeColors(theme, companionPaint);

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
          onClick={companionStatus.onOpen}
          onKeyDown={createEscapeHandler(onEscape)}
          tabIndex={disableTabFocus ? -1 : undefined}
          sx={{
            p: 0,
            width: TOOLBAR_ICON_CANVAS_SIZE_PX,
            height: TOOLBAR_ICON_CANVAS_SIZE_PX,
            "& .MuiSvgIcon-root": {
              fontSize: TOOLBAR_ICON_CANVAS_SIZE_PX,
            },
            ...(companionPaint && {
              bgcolor: companionPaint.background,
              color: companionPaint.foreground,
              "&:hover": {
                bgcolor: companionPaint.hoverBackground,
                "@media (hover: none)": { bgcolor: companionPaint.background },
              },
            }),
          }}
        >
          <CompanionStatusIcon
            status={companionStatus.status}
            variant="toolbar"
            countLabel={visibleCountLabel}
            reserveExternalCountCutout={usesExternalCountPill}
            badgeForeground={companionBadgeColors.foreground}
          />
          {usesExternalCountPill && visibleCountLabel && (
            <Box
              component="span"
              aria-hidden="true"
              data-companion-external-count={visibleCountLabel}
              sx={{
                position: "absolute",
                insetBlockEnd: EXTERNAL_COUNT_BADGE_INSET_BLOCK_END_PX,
                insetInlineEnd: EXTERNAL_COUNT_BADGE_INSET_INLINE_END_PX,
                display: "grid",
                placeItems: "center",
                minWidth: EXTERNAL_COUNT_BADGE_HEIGHT_PX,
                height: EXTERNAL_COUNT_BADGE_HEIGHT_PX,
                px: [...visibleCountLabel].length > 1 ? 0.5 : 0,
                borderRadius: companionStatus.status === "needs_attention" ? 0 : `${EXTERNAL_COUNT_BADGE_HEIGHT_PX / 2}px`,
                clipPath: companionStatus.status === "needs_attention" ? EXTERNAL_COUNT_OCTAGON_CLIP_PATH : undefined,
                bgcolor: companionBadgeColors.fill,
                color: companionBadgeColors.foreground,
                fontSize: "0.625rem",
                fontWeight: 600,
                fontVariantNumeric: "lining-nums proportional-nums",
                lineHeight: 1,
                whiteSpace: "nowrap",
                pointerEvents: "none",
              }}
            >
              <bdi dir="ltr">{visibleCountLabel}</bdi>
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
