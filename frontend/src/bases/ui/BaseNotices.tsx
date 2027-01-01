import { InfoOutlined, WarningAmber } from "@mui/icons-material";
import { Box, Button, Typography } from "@mui/material";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ResponsiveDialogShell } from "../../components/Dialog/ResponsiveDialogShell";
import { settingsUtilityButtonSx } from "../../components/Settings/settingsButtonStyles";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import type { DraftObstacle } from "../baseDraft";
import type { BaseStatus } from "../protocol";
import { barTextButtonSx } from "./BaseBarControls";
import { describeLimit, isLimitProblem } from "./baseText";

interface NoticeSources {
  status: BaseStatus;
  otherLayout: string | undefined;
  /** Why the user cannot save their changes of the base. */
  obstacle: DraftObstacle | null;
  /** Another program changed the base, but the table still shows the changes of the user. */
  changedOutside: boolean;
  /** Name of the action that shows the new version. */
  resetLabel: string;
}

interface ResultNotice {
  id: string;
  /** Short text for the bar above the table. */
  title: string;
  text: string;
  isInfo?: boolean;
  items?: readonly { path: string; detail?: string }[];
  /** Number of items that are not in the list. */
  more?: number;
}

function listNotices(t: TFunction, { status, otherLayout, obstacle, changedOutside, resetLabel }: NoticeSources): readonly ResultNotice[] {
  const notices: ResultNotice[] = [];
  if (obstacle) notices.push({ id: "obstacle", title: t("bases.draft.obstacleTitle"), text: t(`bases.draft.obstacles.${obstacle}`) });
  if (changedOutside) {
    notices.push({
      id: "changed-outside",
      title: t("bases.draft.changedOutsideTitle"),
      text: t("bases.draft.changedOutside", { reset: resetLabel }),
      isInfo: true,
    });
  }
  const { problem, incompleteNotes, deniedFolders, unsafeNames } = status;
  const counted = (count: number) => ({ count, countText: formatLocalizedNumber(count) });
  if (isLimitProblem(problem)) notices.push({ id: "limit", title: t("bases.notices.limitTitle"), text: describeLimit(t, problem) });
  if (deniedFolders.count > 0) {
    const text = t("bases.notices.deniedFolders", counted(deniedFolders.count));
    notices.push({
      id: "folders",
      title: text,
      text,
      items: deniedFolders.items.map((path) => ({ path })),
      more: deniedFolders.count - deniedFolders.items.length,
    });
  }
  if (incompleteNotes.count > 0) {
    const text = t("bases.notices.incompleteNotes", counted(incompleteNotes.count));
    notices.push({
      id: "notes",
      title: text,
      text,
      items: incompleteNotes.items.map(({ path, reason }) => ({ path, detail: t(`bases.notices.reasons.${reason}`) })),
      more: incompleteNotes.count - incompleteNotes.items.length,
    });
  }
  if (unsafeNames > 0) {
    const text = t("bases.notices.unsafeNames", counted(unsafeNames));
    notices.push({ id: "names", title: text, text });
  }
  if (otherLayout) {
    notices.push({
      id: "layout",
      title: t("bases.notices.otherLayoutTitle"),
      text: t("bases.notices.otherLayout", { layout: otherLayout }),
      isInfo: true,
    });
  }
  return notices;
}

interface BaseNoticesProps extends NoticeSources {
  /** Shows only the symbol. */
  isPhone: boolean;
  isTouch: boolean;
}

/** One button above the table for everything that is missing or different, with the details in a dialog. */
export function BaseNotices({ isPhone, isTouch, ...sources }: BaseNoticesProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const notices = listNotices(t, sources);
  const [first] = notices;
  if (!first) return null;
  return (
    <>
      <Button
        size="small"
        color="inherit"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={t("bases.notices.show", { notice: first.title })}
        title={first.title}
        startIcon={first.isInfo ? <InfoOutlined /> : <WarningAmber color="warning" />}
        sx={{
          flexShrink: 1,
          minWidth: isTouch ? 44 : 32,
          ...barTextButtonSx(isTouch),
          ...(isPhone && { "& .MuiButton-startIcon": { m: 0 } }),
        }}
      >
        {!isPhone && (
          <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {first.title}
          </Box>
        )}
      </Button>
      <ResponsiveDialogShell
        open={open}
        onClose={() => setOpen(false)}
        container={viewerFullscreenContainer}
        title={t("bases.notices.title")}
        maxWidth="sm"
        actions={
          <Button onClick={() => setOpen(false)} variant="outlined" sx={settingsUtilityButtonSx}>
            {t("common.actions.close")}
          </Button>
        }
      >
        <Box sx={{ display: "flex", flexDirection: "column", gap: 3 }}>
          {notices.map(({ id, text, items, more = 0 }) => (
            <Box key={id}>
              <Typography>{text}</Typography>
              {items && items.length > 0 && (
                <Box component="ul" sx={{ m: 0, mt: 1, ps: 3 }}>
                  {items.map(({ path, detail }) => (
                    <Box component="li" key={path} sx={{ mb: 0.5, overflowWrap: "anywhere" }}>
                      <Typography component="span" variant="body2">
                        {path}
                      </Typography>
                      {detail && (
                        <Typography variant="body2" sx={{ color: "text.secondary" }}>
                          {detail}
                        </Typography>
                      )}
                    </Box>
                  ))}
                </Box>
              )}
              {more > 0 && (
                <Typography variant="body2" sx={{ color: "text.secondary" }}>
                  {t("bases.notices.more", { count: more, countText: formatLocalizedNumber(more) })}
                </Typography>
              )}
            </Box>
          ))}
        </Box>
      </ResponsiveDialogShell>
    </>
  );
}
