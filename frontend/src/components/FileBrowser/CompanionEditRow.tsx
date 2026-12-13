import ChevronRightIcon from "@mui/icons-material/ChevronRight";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import MoreHorizIcon from "@mui/icons-material/MoreHoriz";
import { Box, Button, CircularProgress, IconButton, Menu, MenuItem, Stack, Tooltip, Typography } from "@mui/material";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDate, formatFileSize } from "../../pages/FileBrowser/formatters";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import type { CompanionNativeEditAction, CompanionNativeEditSession } from "../../types/companionNativeEdit";

export const COMPANION_EDIT_WIDE_LAYOUT = "@container (min-width: 40rem)";
const actionButtonSx = {
  minHeight: TOUCH_TARGET_MIN_SIZE_PX,
  maxWidth: "100%",
  minWidth: 0,
  overflowWrap: "anywhere",
  lineHeight: 1.2,
};

export const companionEditRowGridSx = {
  display: "grid",
  gridTemplateColumns: "minmax(0, 1fr) minmax(0, 44%)",
  gridTemplateAreas: '"file actions" "status actions"',
  columnGap: 1,
  alignItems: "center",
  [COMPANION_EDIT_WIDE_LAYOUT]: {
    gridTemplateColumns: "minmax(0, 1fr) minmax(0, 24%) minmax(0, 28%)",
    gridTemplateAreas: '"file status actions"',
  },
};

interface CompanionEditRowProps {
  session: CompanionNativeEditSession;
  needsAttention: boolean;
  compactActions: boolean;
  reason: string;
  shortReason: string;
  isLastKnown: boolean;
  actionsAvailable: boolean;
  busyAction: string | null;
  feedback: { message: string; error: boolean } | null;
  actionLabel: (action: CompanionNativeEditAction) => string;
  onAction: (session: CompanionNativeEditSession, action: CompanionNativeEditAction) => void;
}

export function CompanionEditRow({
  session,
  needsAttention,
  compactActions,
  reason,
  shortReason,
  isLastKnown,
  actionsAvailable,
  busyAction,
  feedback,
  actionLabel,
  onAction,
}: CompanionEditRowProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const fileButtonRef = useRef<HTMLButtonElement>(null);
  const nameId = useId();
  const detailsId = useId();
  const menuId = useId();
  const actions = actionsAvailable
    ? session.actions.filter((action) => action.safe && (action.id !== "discard_local_edits" || session.discardVersion))
    : [];
  const primary =
    needsAttention || compactActions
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
  const appUse = isLastKnown && session.appUse === "checking" ? "unavailable" : session.appUse;
  const isBusy = (action: CompanionNativeEditAction) => busyAction === `${session.sessionId}:${action.id}`;

  useEffect(() => {
    if (!hasOverflow && menuAnchor) {
      setMenuAnchor(null);
      fileButtonRef.current?.focus({ preventScroll: true });
    }
  }, [hasOverflow, menuAnchor]);

  return (
    <Box
      component="li"
      data-testid={`companion-session-${session.sessionId}`}
      sx={{ borderBottom: 1, borderColor: "divider", overflowWrap: "anywhere" }}
    >
      <Box
        sx={{
          ...companionEditRowGridSx,
          ...(compactActions && !needsAttention && { gridTemplateColumns: "minmax(0, 1fr) auto" }),
          minHeight: TOUCH_TARGET_MIN_SIZE_PX,
          px: 0.5,
        }}
      >
        <Button
          ref={fileButtonRef}
          color="inherit"
          title={session.originalName}
          aria-expanded={expanded}
          aria-controls={expanded ? detailsId : undefined}
          onClick={() => setExpanded((value) => !value)}
          startIcon={
            expanded ? <ExpandMoreIcon /> : <ChevronRightIcon sx={i18n.dir() === "rtl" ? { transform: "scaleX(-1)" } : undefined} />
          }
          sx={{
            ...actionButtonSx,
            gridArea: "file",
            justifyContent: "flex-start",
            textAlign: "start",
            fontWeight: 600,
            lineHeight: 1.35,
            px: 0.5,
            ".MuiButton-startIcon": { marginInline: "0 4px" },
          }}
        >
          <Box
            id={nameId}
            component="span"
            sx={expanded ? { minWidth: 0 } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {session.originalName}
          </Box>
        </Button>
        <Typography
          variant="body2"
          sx={{
            gridArea: "status",
            color: needsAttention ? "error.main" : "text.secondary",
            fontWeight: needsAttention ? 600 : undefined,
            paddingInlineStart: 3.5,
            pb: 0.5,
            [COMPANION_EDIT_WIDE_LAYOUT]: { paddingInlineStart: 0, pb: 0 },
          }}
        >
          {t(`fileBrowser.companionStatus.sessionStates.${needsAttention ? "needs_attention" : session.state}`)}
        </Typography>
        <Box sx={{ gridArea: "actions", display: "flex", justifyContent: "flex-end", alignItems: "center", minWidth: 0 }}>
          {primary && (
            <Button
              sx={actionButtonSx}
              size="small"
              aria-describedby={nameId}
              disabled={busyAction !== null}
              onClick={() => onAction(session, primary)}
              startIcon={isBusy(primary) ? <CircularProgress size={14} color="inherit" /> : undefined}
            >
              {actionLabel(primary)}
            </Button>
          )}
          {needsAttention && (
            <Button
              sx={actionButtonSx}
              size="small"
              aria-describedby={nameId}
              aria-controls={expanded ? detailsId : undefined}
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {t("fileBrowser.companionStatus.session.review")}
            </Button>
          )}
          {hasOverflow && (
            <>
              <Tooltip title={menuLabel}>
                <IconButton
                  aria-label={menuLabel}
                  aria-haspopup="menu"
                  aria-controls={menuOpen ? menuId : undefined}
                  aria-expanded={menuOpen}
                  sx={{ width: TOUCH_TARGET_MIN_SIZE_PX, height: TOUCH_TARGET_MIN_SIZE_PX, flexShrink: 0 }}
                  onClick={(event) => setMenuAnchor(event.currentTarget)}
                  disabled={busyAction !== null}
                >
                  {overflowActions.some(isBusy) ? <CircularProgress size={14} color="inherit" /> : <MoreHorizIcon />}
                </IconButton>
              </Tooltip>
              <Menu
                anchorEl={menuAnchor}
                open={menuOpen}
                onClose={() => setMenuAnchor(null)}
                slotProps={{ list: { id: menuId, "aria-label": menuLabel } }}
              >
                {overflowActions.map((action) => (
                  <MenuItem
                    key={action.id}
                    disabled={busyAction !== null}
                    sx={action.id === "discard_local_edits" || action.id === "remove_local_copy" ? { color: "error.main" } : undefined}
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
      {expanded && (
        <Stack id={detailsId} spacing={0.5} sx={{ paddingInline: 4, pb: 1 }}>
          <Typography variant="body2">{reason}</Typography>
          {session.localNameAdjusted && (
            <Typography variant="caption" color="text.secondary">
              {t("fileBrowser.companionStatus.session.localName", {
                name: session.localName,
                reason: t("fileBrowser.companionStatus.session.localNameGenericReason"),
              })}
            </Typography>
          )}
          <Typography variant="caption" color="text.secondary">
            {t("fileBrowser.companionStatus.session.changedAt", { timestamp: formatDate(session.stateChangedAt) })}
          </Typography>
          {session.state !== "removed" && (
            <>
              <Typography variant="caption" color={session.localSafety === "unavailable" ? "warning.main" : "text.secondary"}>
                {t(`fileBrowser.companionStatus.localSafety.${session.localSafety}`)}
              </Typography>
              <Typography variant="caption" color="text.secondary" sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
                {appUse === "checking" && <CircularProgress size={12} color="inherit" />}
                {appUse === "in_use"
                  ? t("fileBrowser.companionStatus.appUse.inUse", { names: session.appNames.join(", ") })
                  : t(`fileBrowser.companionStatus.appUse.${appUse}`)}
              </Typography>
              {session.sizeBytes !== null && (
                <Typography variant="caption" color="text.secondary">
                  {session.reclaimableBytes === null
                    ? t("fileBrowser.companionStatus.session.retainedSize", { size: formatFileSize(session.sizeBytes) })
                    : t("fileBrowser.companionStatus.session.storage", {
                        size: formatFileSize(session.sizeBytes),
                        reclaimable: formatFileSize(session.reclaimableBytes),
                      })}
                </Typography>
              )}
              <Typography variant="caption" color="text.secondary">
                {t("fileBrowser.companionStatus.workingCopyHelp")}
              </Typography>
            </>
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
