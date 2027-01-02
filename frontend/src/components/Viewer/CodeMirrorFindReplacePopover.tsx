import { Close, FindReplace, KeyboardArrowDown, KeyboardArrowUp, PlaylistAddCheck } from "@mui/icons-material";
import { Box, Button, IconButton, InputAdornment, Portal, TextField, Tooltip, Typography, useTheme } from "@mui/material";
import { type MutableRefObject, type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CODEMIRROR_EDITOR_SHORTCUTS, COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import {
  KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE,
  type KeyboardShortcut,
  KeyboardShortcutScopeContext,
  useKeyboardShortcutScope,
  useKeyboardShortcuts,
  withShortcut,
} from "../../hooks/useKeyboardShortcuts";
import { SCROLLBAR, TOOLBAR_HEIGHT } from "../../theme/constants";
import { FOCUS_COLOR_CSS_VARIABLE, getOverlaySurfaceTokens } from "../../theme/palette";
import { CODEMIRROR_FIND_REPLACE_REPLACE_INPUT_ATTRIBUTE } from "./codeMirrorFindReplaceConstants";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const FOCUSABLE_ELEMENT_SELECTOR = 'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])';

interface HistoryPosition {
  history: string[];
  index: number;
}

export interface CodeMirrorFindReplacePopoverProps {
  canNavigate: boolean;
  canReplace: boolean;
  caseSensitive: boolean;
  currentMatch: number;
  disabled?: boolean;
  findHistory: string[];
  focusTarget: "find" | "replace" | null;
  isReplaceMode: boolean;
  isSearchValid: boolean;
  inline?: boolean;
  shortcuts?: KeyboardShortcut[];
  onCaseSensitiveChange: (enabled: boolean) => void;
  onClose: () => void;
  onFindNext: () => void;
  onFindPrevious: () => void;
  onFocusHandled: () => void;
  onRegexChange: (enabled: boolean) => void;
  onReplaceAll: () => void;
  onReplaceChange: (value: string) => void;
  onReplaceCurrent: () => void;
  onSearchChange: (value: string) => void;
  onWholeWordChange: (enabled: boolean) => void;
  open: boolean;
  regex: boolean;
  replaceHistory: string[];
  replaceText: string;
  searchMatches: number;
  searchPending?: boolean;
  searchError?: string;
  searchText: string;
  wholeWord: boolean;
}

function navigateHistory(
  event: ReactKeyboardEvent<HTMLElement>,
  history: string[],
  historyPositionRef: MutableRefObject<HistoryPosition | null>,
  historyDraftRef: MutableRefObject<string>,
  value: string,
  onValueChange: (value: string) => void
): void {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
    return;
  }

  event.preventDefault();
  event.stopPropagation();

  if (history.length === 0) {
    return;
  }

  const position = historyPositionRef.current;
  const historyIndex = position?.history === history ? position.index : null;
  if (event.key === "ArrowDown" && historyIndex === null) {
    return;
  }

  if (historyIndex === null) {
    historyDraftRef.current = value;
  }

  if (event.key === "ArrowUp") {
    const nextHistoryIndex = historyIndex === null ? 0 : Math.min(historyIndex + 1, history.length - 1);
    const entry = history[nextHistoryIndex];
    if (entry === undefined) return;
    historyPositionRef.current = { history, index: nextHistoryIndex };
    onValueChange(entry);
    return;
  }

  if (historyIndex === null) return;
  const nextHistoryIndex = historyIndex - 1;
  if (nextHistoryIndex < 0) {
    historyPositionRef.current = null;
    onValueChange(historyDraftRef.current);
    return;
  }

  const entry = history[nextHistoryIndex];
  if (entry === undefined) return;
  historyPositionRef.current = { history, index: nextHistoryIndex };
  onValueChange(entry);
}

export function CodeMirrorFindReplacePopover({
  canNavigate,
  canReplace,
  caseSensitive,
  currentMatch,
  disabled = false,
  findHistory,
  focusTarget,
  isReplaceMode,
  isSearchValid,
  inline = false,
  shortcuts,
  onCaseSensitiveChange,
  onClose,
  onFindNext,
  onFindPrevious,
  onFocusHandled,
  onRegexChange,
  onReplaceAll,
  onReplaceChange,
  onReplaceCurrent,
  onSearchChange,
  onWholeWordChange,
  open,
  regex,
  replaceHistory,
  replaceText,
  searchMatches,
  searchPending = false,
  searchError,
  searchText,
  wholeWord,
}: CodeMirrorFindReplacePopoverProps) {
  const { t } = useTranslation();
  const theme = useTheme();
  const findHistoryPositionRef = useRef<HistoryPosition | null>(null);
  const replaceHistoryPositionRef = useRef<HistoryPosition | null>(null);
  const findHistoryDraftRef = useRef("");
  const replaceHistoryDraftRef = useRef("");
  const popoverRef = useRef<HTMLElement | null>(null);
  const [focused, setFocused] = useState(false);
  const scope = useKeyboardShortcutScope(open && inline && focused);
  const hasMatches = isSearchValid && searchMatches > 0;
  const dialogSurfaces = getOverlaySurfaceTokens(theme.palette.background.default, theme.palette.mode);

  useEffect(() => {
    if (open) {
      return;
    }

    findHistoryPositionRef.current = null;
    replaceHistoryPositionRef.current = null;
    findHistoryDraftRef.current = "";
    replaceHistoryDraftRef.current = "";
    setFocused(false);
  }, [open]);

  const setFindInputRef = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && focusTarget === "find") {
        element.focus();
        onFocusHandled();
      }
    },
    [focusTarget, onFocusHandled]
  );

  const setReplaceInputRef = useCallback(
    (element: HTMLInputElement | null) => {
      if (element && focusTarget === "replace") {
        element.focus();
        onFocusHandled();
      }
    },
    [focusTarget, onFocusHandled]
  );

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key !== "Tab" || !popoverRef.current) {
      return;
    }

    const focusableElements = Array.from(popoverRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_ELEMENT_SELECTOR));
    const activeElementIndex = focusableElements.indexOf(document.activeElement as HTMLElement);

    if (activeElementIndex === -1) {
      return;
    }

    const lastFocusableElementIndex = focusableElements.length - 1;
    if (!event.shiftKey && activeElementIndex === lastFocusableElementIndex) {
      event.preventDefault();
      focusableElements[0]?.focus();
    } else if (event.shiftKey && activeElementIndex === 0) {
      event.preventDefault();
      focusableElements[lastFocusableElementIndex]?.focus();
    }
  };

  if (!open) {
    return null;
  }

  const popover = (
    <KeyboardShortcutScopeContext.Provider value={inline ? scope : null}>
      <Box
        aria-label={t("viewer.edit.findReplace")}
        component="section"
        data-testid="code-mirror-find-replace-popover"
        onKeyDown={handleKeyDown}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        {...(inline && { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope })}
        ref={popoverRef}
        role="search"
        sx={{
          backgroundColor: dialogSurfaces.paper,
          // The panel can be in the toolbar of the viewer, which has another background.
          [FOCUS_COLOR_CSS_VARIABLE]: theme.palette.action.focus,
          border: 1,
          borderColor: "divider",
          boxShadow: 8,
          display: "grid",
          fontSize: "0.875rem",
          gap: 0.625,
          maxWidth: inline ? "100%" : `calc(100vw - ${SCROLLBAR.WIDTH_PX + 24}px)`,
          p: 1,
          position: inline ? "absolute" : "fixed",
          insetInlineEnd: inline ? 0 : { xs: `${SCROLLBAR.WIDTH_PX + 8}px`, sm: `${SCROLLBAR.WIDTH_PX + 16}px` },
          top: inline
            ? "100%"
            : {
                xs: `calc(${TOOLBAR_HEIGHT.MOBILE_PX}px + 8px)`,
                sm: `calc(${TOOLBAR_HEIGHT.DESKTOP_PX}px + 8px)`,
              },
          width: inline ? "100%" : { xs: "calc(100vw - 16px)", sm: "26rem" },
          zIndex: (currentTheme) => currentTheme.zIndex.modal + 1,
        }}
      >
        {inline && focused && shortcuts && <EditorFindShortcuts shortcuts={shortcuts} />}
        {searchError && (
          <Typography color="error" role="alert" sx={{ fontSize: "0.875rem", overflowWrap: "anywhere" }}>
            {searchError}
          </Typography>
        )}
        <Box
          sx={{
            alignItems: "center",
            display: "grid",
            gap: 0.625,
            gridTemplateColumns: "minmax(0, 1fr) auto",
            gridTemplateRows: isReplaceMode ? "34px 34px" : "34px",
            minWidth: 0,
          }}
        >
          <TextField
            autoComplete="off"
            disabled={disabled}
            inputRef={setFindInputRef}
            onChange={(event) => {
              findHistoryPositionRef.current = null;
              findHistoryDraftRef.current = event.target.value;
              onSearchChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (event.shiftKey) {
                  onFindPrevious();
                } else {
                  onFindNext();
                }
                return;
              }

              navigateHistory(event, findHistory, findHistoryPositionRef, findHistoryDraftRef, searchText, onSearchChange);
            }}
            placeholder={t("viewer.edit.findWithHistory")}
            size="small"
            slotProps={{
              htmlInput: { "aria-label": t("viewer.edit.find") },
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <Typography
                      aria-live="polite"
                      color={hasMatches || searchPending ? "text.secondary" : "error"}
                      sx={{ fontSize: "0.875rem", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
                    >
                      {searchPending
                        ? t("app.loading")
                        : searchError
                          ? "?"
                          : isSearchValid
                            ? `${currentMatch} / ${searchMatches}`
                            : t("viewer.edit.invalidRegularExpression")}
                    </Typography>
                  </InputAdornment>
                ),
              },
            }}
            sx={{
              gridColumn: 1,
              gridRow: 1,
              minWidth: 0,
              "& .MuiInputBase-input": { fontSize: "0.875rem", py: 0.625 },
              "& .MuiOutlinedInput-root": { minHeight: 34 },
            }}
            value={searchText}
          />
          {isReplaceMode && (
            <TextField
              autoComplete="off"
              disabled={disabled}
              inputRef={setReplaceInputRef}
              onChange={(event) => {
                replaceHistoryPositionRef.current = null;
                replaceHistoryDraftRef.current = event.target.value;
                onReplaceChange(event.target.value);
              }}
              onKeyDown={(event) =>
                navigateHistory(event, replaceHistory, replaceHistoryPositionRef, replaceHistoryDraftRef, replaceText, onReplaceChange)
              }
              placeholder={t("viewer.edit.replaceWithHistory")}
              size="small"
              slotProps={{
                htmlInput: {
                  "aria-label": t("viewer.edit.replace"),
                  [CODEMIRROR_FIND_REPLACE_REPLACE_INPUT_ATTRIBUTE]: "true",
                },
              }}
              sx={{
                gridColumn: 1,
                gridRow: 2,
                minWidth: 0,
                "& .MuiInputBase-input": { fontSize: "0.875rem", py: 0.625 },
                "& .MuiOutlinedInput-root": { minHeight: 34 },
              }}
              value={replaceText}
            />
          )}
          <Box sx={{ alignItems: "center", display: "flex", gap: 0.25, gridColumn: 2, gridRow: 1, justifyContent: "end", minWidth: 0 }}>
            <Box aria-label={t("viewer.edit.matchOptions")} sx={{ alignItems: "center", display: "flex", gap: 0 }}>
              <Tooltip describeChild title={withShortcut(CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_CASE_SENSITIVE)}>
                <span>
                  <IconButton
                    aria-label={t("viewer.edit.caseSensitive")}
                    aria-pressed={caseSensitive}
                    disabled={disabled}
                    onClick={() => onCaseSensitiveChange(!caseSensitive)}
                    size="small"
                    sx={{ color: caseSensitive ? "primary.main" : "inherit", height: 30, p: 0.25, width: 28 }}
                  >
                    <Typography component="span" sx={{ fontSize: "0.875rem", fontWeight: 600, lineHeight: 1 }}>
                      {/* biome-ignore lint/plugin: Aa is the case-sensitivity icon, not interface copy. */}
                      Aa
                    </Typography>
                  </IconButton>
                </span>
              </Tooltip>
              <Tooltip describeChild title={withShortcut(CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_WHOLE_WORD)}>
                <span>
                  <IconButton
                    aria-label={t("viewer.edit.wholeWord")}
                    aria-pressed={wholeWord}
                    disabled={disabled}
                    onClick={() => onWholeWordChange(!wholeWord)}
                    size="small"
                    sx={{ color: wholeWord ? "primary.main" : "inherit", height: 30, p: 0.25, width: 28 }}
                  >
                    <Typography component="span" sx={{ fontSize: "0.875rem", fontWeight: 600, lineHeight: 1 }}>
                      {/* biome-ignore lint/plugin: ab is the whole-word icon, not interface copy. */}
                      ab
                    </Typography>
                  </IconButton>
                </span>
              </Tooltip>
              <Tooltip describeChild title={withShortcut(CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_REGULAR_EXPRESSION)}>
                <span>
                  <IconButton
                    aria-label={t("viewer.edit.regularExpression")}
                    aria-pressed={regex}
                    disabled={disabled}
                    onClick={() => onRegexChange(!regex)}
                    size="small"
                    sx={{ color: regex ? "primary.main" : "inherit", height: 30, p: 0.25, width: 28 }}
                  >
                    <Typography component="span" sx={{ fontSize: "0.875rem", fontWeight: 600, lineHeight: 1 }}>
                      .*
                    </Typography>
                  </IconButton>
                </span>
              </Tooltip>
            </Box>
            <Box sx={{ alignItems: "center", display: "flex", gap: 0, ml: 0.25 }}>
              <Tooltip describeChild title={withShortcut(COMMON_SHORTCUTS.PREVIOUS_MATCH)}>
                <span>
                  <IconButton
                    aria-label={t("viewer.edit.previousMatch")}
                    disabled={!canNavigate}
                    onClick={onFindPrevious}
                    size="small"
                    sx={{ height: 30, p: 0.25, width: 26 }}
                  >
                    <KeyboardArrowUp sx={{ fontSize: "1.125rem" }} />
                  </IconButton>
                </span>
              </Tooltip>
              <Tooltip describeChild title={withShortcut(COMMON_SHORTCUTS.NEXT_MATCH)}>
                <span>
                  <IconButton
                    aria-label={t("viewer.edit.nextMatch")}
                    disabled={!canNavigate}
                    onClick={onFindNext}
                    size="small"
                    sx={{ height: 30, p: 0.25, width: 26 }}
                  >
                    <KeyboardArrowDown sx={{ fontSize: "1.125rem" }} />
                  </IconButton>
                </span>
              </Tooltip>
            </Box>
            <Tooltip describeChild title={withShortcut(COMMON_SHORTCUTS.CLOSE)}>
              <IconButton
                aria-label={t("common.actions.close")}
                onClick={onClose}
                size="small"
                sx={{ height: 30, ml: 0.25, p: 0.25, width: 30 }}
              >
                <Close sx={{ fontSize: "1.125rem" }} />
              </IconButton>
            </Tooltip>
          </Box>
          {isReplaceMode && (
            <Box sx={{ alignItems: "center", display: "flex", gap: 0.25, gridColumn: 2, gridRow: 2, justifyContent: "end", minWidth: 0 }}>
              <Tooltip describeChild title={withShortcut(CODEMIRROR_EDITOR_SHORTCUTS.REPLACE_CURRENT)}>
                <span>
                  <Button
                    aria-label={t("viewer.edit.replaceCurrent")}
                    disabled={!canReplace}
                    onClick={onReplaceCurrent}
                    size="small"
                    startIcon={<FindReplace sx={{ fontSize: "1rem" }} />}
                    sx={{ fontSize: "0.875rem", minHeight: 34, px: 0.75 }}
                    variant="text"
                  >
                    {t("common.actions.replace")}
                  </Button>
                </span>
              </Tooltip>
              <Tooltip describeChild title={withShortcut(CODEMIRROR_EDITOR_SHORTCUTS.REPLACE_ALL)}>
                <span>
                  <Button
                    aria-label={t("viewer.edit.replaceAll")}
                    disabled={!canReplace}
                    onClick={onReplaceAll}
                    size="small"
                    startIcon={<PlaylistAddCheck sx={{ fontSize: "1rem" }} />}
                    sx={{ fontSize: "0.875rem", minHeight: 34, px: 0.75 }}
                    variant="text"
                  >
                    {t("viewer.edit.replaceAll")}
                  </Button>
                </span>
              </Tooltip>
            </Box>
          )}
        </Box>
      </Box>
    </KeyboardShortcutScopeContext.Provider>
  );
  return inline ? popover : <Portal container={viewerFullscreenContainer}>{popover}</Portal>;
}

function EditorFindShortcuts({ shortcuts }: { shortcuts: KeyboardShortcut[] }) {
  useKeyboardShortcuts({
    shortcuts: shortcuts.filter((shortcut) => shortcut.id !== COMMON_SHORTCUTS.CLOSE.id),
    inputSelector: "input, textarea",
  });
  return null;
}
