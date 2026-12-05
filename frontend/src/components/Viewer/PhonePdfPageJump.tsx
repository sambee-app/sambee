import { Box, Button, Popover, TextField } from "@mui/material";
import { type FormEvent, type RefObject, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { PHONE_VIEWER_TOUCH_TARGET_PX, phoneViewerPositionSx } from "./PhoneViewerToolbar";
import type { PageNavigationState } from "./ViewerControls";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const MIN_RESERVED_PAGE_DIGITS = 3;

export function PhonePdfPageJump({
  navigation: { currentPage, totalPages, onPageChange },
  disabled,
  focusBackground,
  contentRef,
}: {
  navigation: PageNavigationState;
  disabled: boolean;
  focusBackground: string;
  contentRef?: RefObject<HTMLElement | null>;
}) {
  const { t, i18n } = useTranslation();
  const direction = i18n.dir();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const submitted = useRef(false);
  const [requested, setRequested] = useState(false);
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState(false);
  const ready = totalPages > 0 && !disabled;
  if (requested && !ready) setRequested(false);
  const open = requested && ready;
  const scope = useKeyboardShortcutScope(open);
  const title = t("viewer.controls.goToPage");
  const close = () => setRequested(false);
  const digits = Math.max(MIN_RESERVED_PAGE_DIGITS, String(totalPages).length);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const text = value.trim();
    const page = Number(text);
    if (!/^[0-9]+$/.test(text) || page < 1 || page > totalPages) {
      setInvalid(true);
      return;
    }
    submitted.current = true;
    onPageChange(page);
    close();
  };

  return (
    <>
      <Button
        ref={trigger}
        variant="text"
        disabled={!ready}
        aria-label={t("viewer.controls.pageJumpLabel", { page: currentPage, total: totalPages })}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          event.currentTarget.focus();
          submitted.current = false;
          setValue(String(currentPage));
          setInvalid(false);
          setRequested(true);
        }}
        sx={{
          ...phoneViewerPositionSx,
          visibility: totalPages > 0 ? undefined : "hidden",
          minHeight: PHONE_VIEWER_TOUCH_TARGET_PX,
          minWidth: PHONE_VIEWER_TOUCH_TARGET_PX,
          color: "inherit",
          "&.Mui-focusVisible": { outline: "none", bgcolor: focusBackground },
        }}
      >
        <Box component="span" sx={{ minWidth: `${digits * 2 + 1}ch`, textAlign: "center" }}>
          <bdi dir="ltr">
            {currentPage}/{totalPages}
          </bdi>
        </Box>
      </Button>
      <Popover
        open={open}
        anchorEl={trigger.current}
        onClose={close}
        container={viewerFullscreenContainer}
        disableScrollLock
        disableRestoreFocus
        dir={direction}
        anchorOrigin={{ vertical: "bottom", horizontal: direction === "rtl" ? "left" : "right" }}
        transformOrigin={{ vertical: "top", horizontal: direction === "rtl" ? "left" : "right" }}
        slotProps={{
          transition: {
            onExited: () => {
              const content = submitted.current ? contentRef?.current : null;
              content?.focus({ preventScroll: true });
              if (!content || document.activeElement !== content) {
                trigger.current?.focus({ preventScroll: true });
              }
            },
          },
          paper: {
            id,
            role: "dialog",
            "aria-modal": true,
            "aria-label": title,
            ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope },
            sx: secondaryToolbarMenuPaperSx,
          },
        }}
      >
        <Box component="form" noValidate onSubmit={submit} sx={{ width: "16rem", maxWidth: "100%", p: 1.5, display: "grid", gap: 1 }}>
          <TextField
            autoFocus
            fullWidth
            size="small"
            label={t("viewer.controls.pageNumber")}
            value={value}
            onFocus={(event) => event.target.select()}
            onChange={(event) => {
              setValue(event.target.value);
              setInvalid(false);
            }}
            error={invalid}
            helperText={invalid ? t("viewer.controls.pageJumpRange", { total: totalPages }) : undefined}
            slotProps={{ htmlInput: { inputMode: "numeric", enterKeyHint: "go", dir: "ltr" } }}
          />
          <Box sx={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: 0.5 }}>
            <Button onClick={close} sx={{ minHeight: PHONE_VIEWER_TOUCH_TARGET_PX }}>
              {t("common.actions.cancel")}
            </Button>
            <Button type="submit" variant="contained" sx={{ minHeight: PHONE_VIEWER_TOUCH_TARGET_PX }}>
              {t("viewer.controls.pageJumpGo")}
            </Button>
          </Box>
        </Box>
      </Popover>
    </>
  );
}
