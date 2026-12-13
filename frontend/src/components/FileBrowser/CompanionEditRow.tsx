import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import {
  Box,
  Button,
  ButtonBase,
  CircularProgress,
  darken,
  IconButton,
  lighten,
  Menu,
  MenuItem,
  Stack,
  type Theme,
  Tooltip,
  Typography,
} from "@mui/material";
import { type FocusEvent, type RefObject, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDate, formatFileSize } from "../../pages/FileBrowser/formatters";
import { getControlAccentColor } from "../../theme/commonStyles";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import type { CompanionNativeEditAction, CompanionNativeEditSession } from "../../types/companionNativeEdit";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";

const fileColumn = "minmax(0, 1fr)";
const statusColumn = "minmax(0, 24%)";
const actionsColumn = "minmax(0, 28%)";
const wideColumns = `${fileColumn} ${statusColumn} ${actionsColumn}`;
const DESTRUCTIVE_TEXT_CONTRAST_ADJUSTMENT = 0.25;
const DESKTOP_ROW_ACTION_MIN_HEIGHT_PX = 34;
const FINE_POINTER_QUERY = "@media (pointer: fine)";
const actionFocusSx = {
  outline: (theme: Theme) => `2px solid ${getControlAccentColor(theme)}`,
  outlineOffset: "-2px",
};

export const companionEditDestructiveColor = (theme: Theme) =>
  theme.palette.mode === "light"
    ? darken(theme.palette.error.dark, DESTRUCTIVE_TEXT_CONTRAST_ADJUSTMENT)
    : lighten(theme.palette.error.light, DESTRUCTIVE_TEXT_CONTRAST_ADJUSTMENT);

export const companionEditWideGridSx = {
  display: "grid",
  gridTemplateColumns: wideColumns,
  gridTemplateAreas: '"file status actions"',
  columnGap: 1,
  alignItems: "center",
  px: 0.5,
};

export interface CompanionEditActionFocus {
  sessionId: string;
  control: HTMLButtonElement;
}

interface CompanionEditRowProps {
  session: CompanionNativeEditSession;
  needsAttention: boolean;
  wideLayout: boolean;
  reason: string;
  shortReason: string;
  isLastKnown: boolean;
  actionsAvailable: boolean;
  busyAction: string | null;
  actionFocusRef: RefObject<CompanionEditActionFocus | null>;
  feedback: { message: string; error: boolean } | null;
  actionLabel: (action: CompanionNativeEditAction) => string;
  onAction: (session: CompanionNativeEditSession, action: CompanionNativeEditAction) => void;
}

export function CompanionEditRow({
  session,
  needsAttention,
  wideLayout,
  reason,
  shortReason,
  isLastKnown,
  actionsAvailable,
  busyAction,
  actionFocusRef,
  feedback,
  actionLabel,
  onAction,
}: CompanionEditRowProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const disclosureRef = useRef<HTMLButtonElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuListRef = useRef<HTMLUListElement>(null);
  const focusedMenuItemRef = useRef<HTMLElement | null>(null);
  const nameId = useId();
  const detailsId = useId();
  const menuId = useId();
  const actions = actionsAvailable
    ? session.actions.filter((action) => action.safe && (action.id !== "discard_local_edits" || session.discardVersion))
    : [];
  const primary =
    needsAttention || !wideLayout
      ? undefined
      : actions.find(
          (action) =>
            !action.confirmationRequired &&
            (session.observationState === "watching" ? action.id === "stop_watching" : action.id === "resume_watching")
        );
  const overflowActions = actions.filter((action) => action !== primary);
  const hasOverflow = overflowActions.length > 0;
  const menuOpen = menuAnchor !== null && hasOverflow;
  const menuLabel = t("fileBrowser.companionStatus.session.moreActions", { name: session.originalName });
  const isBusy = (action: CompanionNativeEditAction) => busyAction === `${session.sessionId}:${action.id}`;

  // MUI cannot restore focus to a disabled or removed trigger. Check the rendered controls after a poll, resize, or action.
  useEffect(() => {
    if (menuAnchor && (!hasOverflow || focusedMenuItemRef.current?.isConnected === false)) {
      setMenuAnchor(null);
    } else if (menuOpen || busyAction !== null) {
      return;
    }

    const focused = actionFocusRef.current;
    const target = focused?.sessionId === session.sessionId ? focused.control : null;
    if (!target || busyAction !== null) return;
    const active = document.activeElement;
    const focusFellBack =
      active === document.body ||
      (active instanceof HTMLElement && active.tabIndex === -1 && active.contains(disclosureRef.current)) ||
      menuListRef.current?.contains(active);
    if (focusFellBack) {
      const availableTarget = target.isConnected && !target.disabled ? target : menuTriggerRef.current;
      if (availableTarget) availableTarget.focus({ preventScroll: true });
      else {
        actionFocusRef.current = null;
        disclosureRef.current?.focus({ preventScroll: true });
      }
    } else if (active !== target) {
      actionFocusRef.current = null;
    }
    focusedMenuItemRef.current = null;
  });

  const rememberAction = (control: HTMLButtonElement) => {
    if (control === document.activeElement) actionFocusRef.current = { sessionId: session.sessionId, control };
  };
  const forgetActionOnBlur = (next: EventTarget | null) => {
    if (
      next instanceof HTMLElement &&
      next !== document.body &&
      next !== primaryRef.current &&
      next !== menuTriggerRef.current &&
      !menuListRef.current?.contains(next) &&
      !(next.tabIndex === -1 && next.contains(disclosureRef.current))
    ) {
      if (actionFocusRef.current?.sessionId === session.sessionId) actionFocusRef.current = null;
    }
  };

  const removed = session.state === "removed";
  const stopped = !removed && session.observationState === "not_watching";
  const waitingForApp = session.reasonCode === "waiting_for_application";
  const showAppUse = !removed && !isLastKnown && session.appUse !== "none" && (waitingForApp || stopped || needsAttention);
  const timestamp = expanded ? formatDate(session.stateChangedAt) : "";
  const metadata = expanded
    ? [
        timestamp && t("fileBrowser.companionStatus.session.changedAt", { timestamp }),
        !removed &&
          session.sizeBytes !== null &&
          (stopped && session.reclaimableBytes !== null
            ? t("fileBrowser.companionStatus.session.storage", {
                size: formatFileSize(session.sizeBytes),
                reclaimable: formatFileSize(session.reclaimableBytes),
              })
            : t("fileBrowser.companionStatus.session.retainedSize", { size: formatFileSize(session.sizeBytes) })),
      ].filter(Boolean)
    : [];

  return (
    <Box
      component="li"
      data-testid={`companion-session-${session.sessionId}`}
      sx={{ borderBottom: 1, borderColor: "divider", overflowWrap: "anywhere" }}
    >
      <Box
        sx={{
          ...companionEditWideGridSx,
          ...(!wideLayout && { gridTemplateColumns: `${fileColumn} auto`, gridTemplateAreas: '"file actions"' }),
          minHeight: TOUCH_TARGET_MIN_SIZE_PX,
          py: 0.75,
        }}
      >
        <ButtonBase
          ref={disclosureRef}
          type="button"
          title={session.originalName}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded((value) => !value)}
          sx={{
            gridColumn: wideLayout ? "file-start / status-end" : "file",
            gridRow: 1,
            display: "grid",
            gridTemplateColumns: wideLayout ? "subgrid" : fileColumn,
            columnGap: "inherit",
            alignSelf: "stretch",
            minWidth: TOUCH_TARGET_MIN_SIZE_PX,
            minHeight: TOUCH_TARGET_MIN_SIZE_PX,
            [FINE_POINTER_QUERY]: { minHeight: DESKTOP_ROW_ACTION_MIN_HEIGHT_PX },
            borderRadius: 1,
            textAlign: "start",
            lineHeight: 1.35,
            py: 0.5,
            "&:hover, &.Mui-focusVisible": { bgcolor: "action.hover" },
            "&.Mui-focusVisible": actionFocusSx,
          }}
        >
          <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 0.5, px: 0.5, minWidth: 0 }}>
            {expanded ? (
              <ExpandMoreIcon fontSize="small" sx={{ flexShrink: 0 }} />
            ) : (
              <ChevronRightIcon fontSize="small" sx={{ flexShrink: 0, transform: i18n.dir() === "rtl" ? "scaleX(-1)" : undefined }} />
            )}
            <Typography
              id={nameId}
              component="bdi"
              variant="body2"
              dir="auto"
              sx={{
                fontWeight: 600,
                minWidth: 0,
                ...(!expanded && { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }),
              }}
            >
              {session.originalName}
            </Typography>
          </Box>
          <Box component="span" sx={{ minWidth: 0, paddingInlineStart: wideLayout ? 0 : 3.5 }}>
            <Typography
              component="span"
              variant="body2"
              sx={{ color: needsAttention ? "error.main" : "text.secondary", fontWeight: needsAttention ? 600 : undefined }}
            >
              {t(`fileBrowser.companionStatus.sessionStates.${needsAttention ? "needs_attention" : session.state}`)}
            </Typography>
            {needsAttention && (
              <Typography component="span" variant="caption" color="text.secondary" sx={{ display: "block" }}>
                {t("fileBrowser.companionStatus.session.review")}
              </Typography>
            )}
          </Box>
        </ButtonBase>
        <Box sx={{ gridArea: "actions", display: "flex", justifyContent: "flex-end", alignItems: "center", minWidth: 0 }}>
          {primary && (
            <Button
              key={primary.id}
              ref={primaryRef}
              variant="outlined"
              sx={{
                ...settingsUtilityButtonSx,
                minWidth: TOUCH_TARGET_MIN_SIZE_PX,
                minHeight: TOUCH_TARGET_MIN_SIZE_PX,
                [FINE_POINTER_QUERY]: { minHeight: DESKTOP_ROW_ACTION_MIN_HEIGHT_PX },
                maxWidth: "100%",
                px: 1.5,
                py: 0.5,
                whiteSpace: "normal",
                overflowWrap: "anywhere",
                lineHeight: 1.2,
              }}
              size="small"
              aria-describedby={nameId}
              disabled={busyAction !== null}
              onFocus={(event) => rememberAction(event.currentTarget)}
              onBlur={(event) => forgetActionOnBlur(event.relatedTarget)}
              onClick={(event) => {
                rememberAction(event.currentTarget);
                onAction(session, primary);
              }}
              startIcon={isBusy(primary) ? <CircularProgress size={14} color="inherit" /> : undefined}
            >
              {actionLabel(primary)}
            </Button>
          )}
          {hasOverflow && (
            <>
              <Tooltip title={menuLabel}>
                <IconButton
                  ref={menuTriggerRef}
                  aria-label={menuLabel}
                  aria-haspopup="menu"
                  aria-controls={menuOpen ? menuId : undefined}
                  aria-expanded={menuOpen}
                  sx={{
                    width: TOUCH_TARGET_MIN_SIZE_PX,
                    height: TOUCH_TARGET_MIN_SIZE_PX,
                    flexShrink: 0,
                    "&.Mui-focusVisible": actionFocusSx,
                  }}
                  onFocus={(event) => rememberAction(event.currentTarget)}
                  onBlur={(event) => forgetActionOnBlur(event.relatedTarget)}
                  onClick={(event) => setMenuAnchor(event.currentTarget)}
                  disabled={busyAction !== null}
                >
                  {overflowActions.some(isBusy) ? <CircularProgress size={14} color="inherit" /> : <MoreHorizIcon />}
                </IconButton>
              </Tooltip>
              <Menu
                anchorEl={menuAnchor}
                open={menuOpen}
                disableRestoreFocus
                onClose={() => setMenuAnchor(null)}
                slotProps={{
                  list: {
                    id: menuId,
                    ref: menuListRef,
                    "aria-label": menuLabel,
                    onFocus: (event: FocusEvent<HTMLUListElement>) => {
                      if (menuTriggerRef.current) {
                        actionFocusRef.current = { sessionId: session.sessionId, control: menuTriggerRef.current };
                      }
                      focusedMenuItemRef.current = event.target instanceof HTMLElement ? event.target : null;
                    },
                    onBlur: (event: FocusEvent<HTMLUListElement>) => forgetActionOnBlur(event.relatedTarget),
                  },
                }}
              >
                {overflowActions.map((action) => (
                  <MenuItem
                    key={action.id}
                    disabled={busyAction !== null}
                    sx={{
                      minHeight: TOUCH_TARGET_MIN_SIZE_PX,
                      whiteSpace: "normal",
                      overflowWrap: "anywhere",
                      color:
                        action.id === "discard_local_edits" || action.id === "remove_local_copy"
                          ? companionEditDestructiveColor
                          : "text.primary",
                      "&:hover, &.Mui-focusVisible": { bgcolor: "action.hover" },
                      "&.Mui-focusVisible": actionFocusSx,
                    }}
                    onClick={() => {
                      setMenuAnchor(null);
                      onAction(session, action);
                    }}
                  >
                    {actionLabel(action)}
                  </MenuItem>
                ))}
              </Menu>
            </>
          )}
        </Box>
      </Box>
      {needsAttention && !expanded && (
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ paddingInline: 4, mb: 1, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}
        >
          {shortReason}
        </Typography>
      )}
      {stopped && !expanded && (
        <Typography variant="caption" component="p" color="text.secondary" sx={{ paddingInline: 4, pb: 1 }}>
          {t("fileBrowser.companionStatus.session.staleCopy")}
        </Typography>
      )}
      {expanded && (
        <Stack id={detailsId} spacing={0.5} sx={{ paddingInline: 4, pt: 0.25, pb: 1.5 }}>
          <Typography variant="body2" color={needsAttention ? "text.primary" : "text.secondary"}>
            {reason}
          </Typography>
          {stopped && (
            <Typography variant="body2" color="text.secondary">
              {session.reasonCode !== "watching_stopped" && `${t("fileBrowser.companionStatus.sessionReasons.watching_stopped")} `}
              {t("fileBrowser.companionStatus.session.staleCopy")}
            </Typography>
          )}
          {session.localNameAdjusted && session.localName !== session.originalName && (
            <Typography variant="caption" color="text.secondary">
              {t("fileBrowser.companionStatus.session.localName", {
                name: session.localName,
                reason: t("fileBrowser.companionStatus.session.localNameGenericReason"),
              })}
            </Typography>
          )}
          {!removed && session.localSafety !== "verified_safe" && (
            <Typography variant="body2" color={session.localSafety === "unavailable" ? "warning.main" : "text.secondary"}>
              {t(`fileBrowser.companionStatus.localSafety.${session.localSafety}`)}
            </Typography>
          )}
          {needsAttention && session.conflictCopyConfirmed && (
            <Typography variant="body2">
              {session.confirmedConflictCopyPath
                ? t("fileBrowser.companionStatus.confirm.conflictCopyAlreadyConfirmedAtPath", { path: session.confirmedConflictCopyPath })
                : t("fileBrowser.companionStatus.confirm.conflictCopyAlreadyConfirmed")}
            </Typography>
          )}
          {showAppUse && (
            <Typography variant="caption" color="text.secondary" sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
              {session.appUse === "checking" && <CircularProgress size={12} color="inherit" sx={{ flexShrink: 0 }} />}
              {session.appUse === "in_use"
                ? t("fileBrowser.companionStatus.appUse.inUse", { names: session.appNames.join(", ") })
                : t(`fileBrowser.companionStatus.appUse.${session.appUse}`)}
            </Typography>
          )}
          {metadata.length > 0 && (
            <Typography variant="caption" color="text.secondary">
              {metadata.join(" \u00b7 ")}
            </Typography>
          )}
        </Stack>
      )}
      {feedback && (
        <Typography
          role={feedback.error ? "alert" : "status"}
          variant="caption"
          component="div"
          sx={{ color: feedback.error ? "error.main" : "text.secondary", paddingInline: 4, pb: 1 }}
        >
          {feedback.message}
        </Typography>
      )}
    </Box>
  );
}
