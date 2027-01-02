import {
  ArrowBack,
  ArrowForward,
  Close,
  Delete,
  Download,
  FindReplace,
  RotateLeft,
  RotateRight,
  Search,
  Share,
  ZoomIn,
  ZoomOut,
} from "@mui/icons-material";
import { Box, Button, CircularProgress, IconButton, TextField, Typography, useMediaQuery, useTheme } from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import React, { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import { withShortcut } from "../../hooks/useKeyboardShortcuts";
import { PAGE_INPUT, RESPONSIVE_FONT_SIZE, TOOLBAR_HEIGHT, Z_INDEX } from "../../theme/constants";
import { FOCUS_COLOR_CSS_VARIABLE } from "../../theme/palette";
import { getViewerToolbarForegroundColors, VIEWER_DEFAULTS } from "../../theme/viewerStyles";
import { CompactBadge as Chip } from "../CompactBadge";
import { DesktopViewerActionMenu } from "./DesktopViewerActionMenu";
import { PhonePdfPageJump } from "./PhonePdfPageJump";
import { PHONE_VIEWER_TOUCH_TARGET_PX, PhoneViewerToolbar, phoneViewerPositionSx, ViewerFindScope } from "./PhoneViewerToolbar";
import { toolbarActionTooltip } from "./viewerToolbarActions";

export const VIEWER_SEARCH_INPUT_ATTRIBUTE = "data-viewer-search-input";
const FIND_PROGRESS_SPINNER_SIZE = 16;

/**
 * Configuration for which controls to display
 */
export interface ViewerControlsConfig {
  /** Show navigation buttons (Previous/Next) */
  navigation?: boolean;
  /** Show page navigation with input field (for PDFs) */
  pageNavigation?: boolean;
  /** Show zoom controls (desktop only, mobile uses pinch-to-zoom) */
  zoom?: boolean;
  /** Show rotation controls (for images) */
  rotation?: boolean;
  /** Show search toggle/functionality */
  search?: boolean;
  /** Show download button */
  download?: boolean;
  /** Show share button */
  share?: boolean;
}

/**
 * Navigation state for gallery/multi-item viewing
 */
export interface NavigationState {
  currentIndex: number;
  /** Position to show while the selected item is still loading. */
  displayedIndex?: number;
  totalItems: number;
  reservePosition?: boolean;
  onNext?: () => void;
  onPrevious?: () => void;
}

/**
 * Page navigation state for PDFs
 */
export interface PageNavigationState {
  currentPage: number;
  totalPages: number;
  onPageChange: (page: number) => void;
}

/**
 * Zoom control state
 */
export interface ZoomState {
  onZoomIn: () => void;
  onZoomOut: () => void;
}

/**
 * Rotation control state (for images)
 */
export interface RotationState {
  onRotateLeft: () => void;
  onRotateRight: () => void;
}

/**
 * Search control state
 */
export interface SearchState {
  searchText: string;
  onSearchChange: (text: string) => void;
  searchMatches?: number;
  currentMatch?: number;
  onSearchNext?: () => void;
  onSearchPrevious?: () => void;
  searchPanelOpen?: boolean;
  /** Keep the toolbar search control collapsed while another surface owns the panel. */
  hideSearchPanel?: boolean;
  onSearchPanelToggle?: (open: boolean) => void;
  onOpenReplace?: () => void;
  onSearchClose?: (reason: "escape" | "toggle") => void;
  clearSearchOnClose?: boolean;
  isSearchable?: boolean;
  searchUnavailableTitle?: string;
  status?: { pending: true; message?: string } | { pending?: false; message: string };
}

export interface ViewerControlsProps {
  /** Filename to display in the toolbar */
  filename: string;
  /** Optional adornment rendered next to the filename */
  filenameAdornment?: React.ReactNode;
  phoneStatus?: { readOnly?: boolean; unsaved?: boolean };
  reserveSave?: boolean;
  reserveDelete?: boolean;
  deleteNavigationPending?: boolean;
  desktopActions?: { primary?: ViewerToolbarAction; keepPrimaryFocusable?: boolean; menu: ViewerToolbarAction[] };
  phoneActions?: ViewerToolbarAction[];
  editorSearchPanel?: React.ReactNode;
  contentRef?: React.RefObject<HTMLElement | null>;
  /** Configuration for which controls to show */
  config: ViewerControlsConfig;
  /** Close handler */
  onClose: () => void;
  /** Navigation state (optional) */
  navigation?: NavigationState;
  /** Page navigation state (optional, for PDFs) */
  pageNavigation?: PageNavigationState;
  /** Zoom state (optional) */
  zoom?: ZoomState;
  /** Rotation state (optional, for images) */
  rotation?: RotationState;
  /** Search state (optional) */
  search?: SearchState;
  /** Generic viewer actions rendered as text buttons or icon buttons */
  actions?: ViewerToolbarAction[];
  /** Optional component rendered with viewer actions in the toolbar */
  toolbarAccessory?: React.ReactNode;
  /** Download handler (optional) */
  onDownload?: () => void;
  /** Share handler (optional) */
  onShare?: () => void;
  /** Warm share payload on early user intent (optional) */
  onShareIntent?: () => void;
  /** Disable share button while work is in progress */
  shareDisabled?: boolean;
  /** Disable page and viewing controls while content is unavailable */
  controlsDisabled?: boolean;
  /** Keep temporarily disabled controls at full contrast. */
  controlsPending?: boolean;
  /** Override gallery navigation disable behavior when navigation remains safe */
  navigationDisabled?: boolean;
  /** Disable download while the source is not yet available */
  downloadDisabled?: boolean;
  /** Toolbar background color from theme */
  toolbarBackground?: string;
  /** Toolbar text color from theme */
  toolbarText?: string;
  /** Whether to render the default close button */
  showCloseButton?: boolean;
}

interface ViewerFilenameBadgeProps {
  label: string;
  toolbarText?: string;
}

interface ViewerToolbarActionBase {
  id: string;
  onClick: () => void;
  label: string;
  icon: React.ReactNode;
  ariaLabel?: string;
  /** An explanation. Without it, the tooltip of a button is the label with the shortcut. */
  title?: string;
  /** Display label of the keyboard shortcut. Menus show it next to the label of the action. */
  shortcut?: string;
  disabled?: boolean;
  placement?: "save" | "delete";
  opens?: "find" | "dialog";
  busy?: boolean;
  onIntent?: () => void;
}

export interface ViewerButtonToolbarAction extends ViewerToolbarActionBase {
  kind?: "button";
  variant?: "text" | "outlined" | "contained";
}

export interface ViewerIconToolbarAction extends ViewerToolbarActionBase {
  kind: "icon";
}

export type ViewerToolbarAction = ViewerButtonToolbarAction | ViewerIconToolbarAction;

export const ViewerFilenameBadge: React.FC<ViewerFilenameBadgeProps> = ({ label, toolbarText = VIEWER_DEFAULTS.TOOLBAR_TEXT }) => {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const toolbarForegrounds = getViewerToolbarForegroundColors(toolbarText);

  return (
    <Chip
      component="span"
      label={label}
      size="small"
      variant="outlined"
      sx={{
        height: isMobile ? 20 : 22,
        color: toolbarText,
        borderColor: toolbarForegrounds.disabled,
        backgroundColor: toolbarForegrounds.subtleBackground,
        "& .MuiChip-label": {
          px: isMobile ? 0.75 : 1,
          fontSize: isMobile ? "0.6875rem" : "0.75rem",
          fontWeight: 600,
          lineHeight: 1,
        },
      }}
    />
  );
};

/**
 * Centralized viewer controls component
 * Shared toolbar for image and PDF viewers with configurable buttons
 */
export const ViewerControls: React.FC<ViewerControlsProps> = ({
  filename,
  config,
  onClose,
  navigation,
  pageNavigation,
  zoom,
  filenameAdornment,
  phoneStatus,
  reserveSave = false,
  reserveDelete = false,
  deleteNavigationPending = false,
  desktopActions,
  phoneActions,
  editorSearchPanel,
  contentRef,
  rotation,
  search,
  actions,
  toolbarAccessory,
  onDownload,
  onShare,
  onShareIntent,
  shareDisabled = false,
  controlsDisabled = false,
  controlsPending = false,
  navigationDisabled = controlsDisabled,
  downloadDisabled = false,
  toolbarBackground = VIEWER_DEFAULTS.TOOLBAR_BG,
  toolbarText = VIEWER_DEFAULTS.TOOLBAR_TEXT,
  showCloseButton = true,
}) => {
  const theme = useTheme();
  const isMobile = useMediaQuery(theme.breakpoints.down("sm"));
  const { t } = useTranslation();
  const toolbarForegrounds = getViewerToolbarForegroundColors(toolbarText);
  const pageControlsDisabled = controlsDisabled || !pageNavigation?.totalPages;
  const previousPageUnavailable = pageNavigation !== undefined && pageNavigation.currentPage <= 1;
  const nextPageUnavailable = Boolean(pageNavigation?.totalPages && pageNavigation.currentPage >= pageNavigation.totalPages);
  const useDesktopSearchOverlay = Boolean(desktopActions || config.pageNavigation) && !isMobile;
  const [pageInput, setPageInput] = useState(pageNavigation ? pageNavigation.currentPage.toString() : "");
  const [localShowSearch, setLocalShowSearch] = useState(false);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Use controlled search panel state if provided, otherwise use local state
  const showSearch = !controlsPending && !search?.hideSearchPanel && (search?.searchPanelOpen ?? localShowSearch);
  const searchTextLength = search?.searchText.length ?? 0;
  const searchMatches = search?.searchMatches ?? 0;
  const currentMatch = search?.currentMatch ?? 0;
  const currentPage = pageNavigation?.currentPage;
  const canNavigateSearch = !search?.status && searchMatches > 0;
  const searchUnavailable = search?.status && !search.status.pending;
  const pendingSearchMessage = search?.status?.pending ? search.status.message : undefined;
  const searchSurfaceOpen = !controlsPending && (search?.searchPanelOpen ?? showSearch);
  const previousShowSearchRef = useRef(showSearch);
  const closeSearch = (reason: "escape" | "toggle") => {
    setShowSearch(false);

    if (search?.clearSearchOnClose !== false) {
      search?.onSearchChange("");
    }

    search?.onSearchClose?.(reason);
    if (useDesktopSearchOverlay && showSearch && !contentRef?.current?.contains(document.activeElement)) {
      searchButtonRef.current?.focus({ preventScroll: true });
    }
  };

  const setShowSearch = (open: boolean) => {
    if (search?.onSearchPanelToggle) {
      search.onSearchPanelToggle(open);
    } else {
      setLocalShowSearch(open);
    }
  };

  // Update page input when page changes externally
  React.useEffect(() => {
    if (currentPage !== undefined) {
      setPageInput(currentPage.toString());
    }
  }, [currentPage]);

  React.useEffect(() => {
    const justOpened = showSearch && !previousShowSearchRef.current;
    previousShowSearchRef.current = showSearch;

    if (!justOpened) {
      return;
    }

    if (!showSearch) {
      return;
    }

    const searchInput = searchInputRef.current;

    if (!searchInput) {
      return;
    }

    searchInput.focus();

    if (searchTextLength > 0) {
      searchInput.select();
    }
  }, [showSearch, searchTextLength]);

  const handlePageInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setPageInput(event.target.value);
  };

  const commitPageInput = (rawValue: string) => {
    if (!pageNavigation || pageControlsDisabled) return;
    const pageNum = Number.parseInt(rawValue, 10);
    if (pageNum >= 1 && pageNum <= pageNavigation.totalPages) {
      pageNavigation.onPageChange(pageNum);
    } else {
      setPageInput(pageNavigation.currentPage.toString());
    }
  };

  const getInputValue = (eventTarget: EventTarget | null) => {
    return eventTarget instanceof HTMLInputElement ? eventTarget.value : pageInput;
  };

  const handlePageInputBlur = (event: React.FocusEvent<HTMLInputElement>) => {
    commitPageInput(getInputValue(event.target));
  };

  const handlePageInputSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    commitPageInput(pageInput);

    if (document.activeElement instanceof HTMLInputElement) {
      document.activeElement.blur();
    }
  };

  const handlePreviousPage = () => {
    if (!pageNavigation) return;
    if (pageNavigation.currentPage > 1) {
      pageNavigation.onPageChange(pageNavigation.currentPage - 1);
    }
  };

  const handleNextPage = () => {
    if (!pageNavigation) return;
    if (pageNavigation.currentPage < pageNavigation.totalPages) {
      pageNavigation.onPageChange(pageNavigation.currentPage + 1);
    }
  };

  const renderToolbarAction = (action: ViewerToolbarAction, primary?: { keepFocusable?: boolean }) => {
    if (action.kind === "icon") {
      const disabled = controlsDisabled || action.disabled;
      const keepFocusable = primary?.keepFocusable;
      return (
        <IconButton
          key={action.id}
          color="inherit"
          onClick={disabled ? undefined : action.onClick}
          aria-label={action.ariaLabel ?? action.label}
          title={toolbarActionTooltip(action)}
          disabled={!keepFocusable && disabled}
          aria-disabled={keepFocusable && disabled ? true : undefined}
          aria-busy={action.busy || undefined}
          aria-haspopup={action.opens === "dialog" ? "dialog" : undefined}
          size={isMobile ? "small" : "medium"}
          disableRipple={Boolean(primary)}
          sx={{
            ...(primary && {
              "&[aria-disabled='true']": { cursor: "default" },
              "&[aria-disabled='true']:not([aria-busy='true'])": { color: toolbarForegrounds.disabled },
            }),
            "&.Mui-disabled[aria-busy='true']": { color: "inherit" },
          }}
        >
          {action.icon}
        </IconButton>
      );
    }

    return (
      <Button
        key={action.id}
        color="inherit"
        onClick={action.onClick}
        aria-label={action.ariaLabel ?? action.label}
        title={toolbarActionTooltip(action)}
        disabled={controlsDisabled || action.disabled}
        size={isMobile ? "small" : "medium"}
        variant={action.variant ?? "text"}
        sx={{
          color: toolbarText,
          borderColor: toolbarForegrounds.disabled,
          whiteSpace: "nowrap",
          minWidth: 0,
          px: isMobile ? 1 : 1.5,
        }}
      >
        {action.label}
      </Button>
    );
  };

  const focusedFieldSx = { "& .MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline": { borderColor: toolbarText } };
  const renderPageField = () => (
    <TextField
      value={pageInput}
      onChange={handlePageInputChange}
      disabled={pageControlsDisabled}
      size="small"
      slotProps={{
        htmlInput: {
          "aria-label": t("viewer.controls.pageNumber"),
          inputMode: "numeric",
          pattern: "[0-9]*",
          onBlur: handlePageInputBlur,
        },
      }}
      sx={{
        width: { sm: PAGE_INPUT.WIDTH_NARROW_DESKTOP_PX, md: PAGE_INPUT.WIDTH_DESKTOP_PX },
        "& .MuiInputBase-root": {
          color: toolbarText,
          fontSize: "0.875rem",
          fontVariantNumeric: "tabular-nums",
        },
        "& .MuiOutlinedInput-notchedOutline": { borderColor: toolbarForegrounds.border },
        "&:hover .MuiOutlinedInput-notchedOutline": { borderColor: toolbarForegrounds.borderHover },
        ...focusedFieldSx,
        "& .MuiInputBase-input": {
          textAlign: "center",
          padding: `${PAGE_INPUT.PADDING_DESKTOP_PX}px`,
        },
        ...(controlsPending && {
          "& .MuiOutlinedInput-root.Mui-disabled .MuiOutlinedInput-notchedOutline": { borderColor: toolbarForegrounds.border },
          "& .MuiInputBase-input.Mui-disabled": { WebkitTextFillColor: toolbarText },
        }),
      }}
    />
  );

  const mobileCommands: ViewerToolbarAction[] = isMobile
    ? [
        ...(config.search && search && !searchSurfaceOpen
          ? [
              {
                id: "find",
                label: t("viewer.edit.find"),
                icon: <Search />,
                onClick: () => setShowSearch(true),
                disabled: controlsDisabled || search.isSearchable === false,
                title:
                  search.isSearchable === false ? (search.searchUnavailableTitle ?? t("viewer.controls.searchUnavailable")) : undefined,
                opens: "find" as const,
              },
            ]
          : []),
        ...(config.search && search?.onOpenReplace && !searchSurfaceOpen
          ? [
              {
                id: "replace",
                label: t("viewer.edit.replace"),
                icon: <FindReplace />,
                onClick: search.onOpenReplace,
                disabled: controlsDisabled || search.isSearchable === false,
                opens: "find" as const,
              },
            ]
          : []),
        ...(config.rotation && rotation
          ? [
              {
                id: "rotate-left",
                label: t("viewer.controls.rotateLeft"),
                icon: <RotateLeft />,
                onClick: rotation.onRotateLeft,
                disabled: controlsDisabled,
              },
              {
                id: "rotate-right",
                label: t("viewer.controls.rotateRight"),
                icon: <RotateRight />,
                onClick: rotation.onRotateRight,
                disabled: controlsDisabled,
              },
            ]
          : []),
        ...(config.download && onDownload
          ? [{ id: "download", label: t("common.actions.download"), icon: <Download />, onClick: onDownload, disabled: downloadDisabled }]
          : []),
        ...(config.share && onShare
          ? [
              {
                id: "share",
                label: t("common.actions.share"),
                icon: <Share />,
                onClick: onShare,
                onIntent: onShareIntent,
                disabled: controlsDisabled || shareDisabled,
              },
            ]
          : []),
        ...(actions ?? []).map((action) => ({ ...action, disabled: controlsDisabled || action.disabled })),
        ...(phoneActions ?? []),
      ]
    : [];
  const closeButton = (
    <IconButton
      color="inherit"
      onClick={onClose}
      title={withShortcut(COMMON_SHORTCUTS.CLOSE)}
      aria-label={t("common.actions.close")}
      size="medium"
    >
      <Close />
    </IconButton>
  );
  const searchButton = config.search && search && !isMobile && (
    <IconButton
      ref={searchButtonRef}
      color="inherit"
      onClick={() => {
        if (useDesktopSearchOverlay && searchSurfaceOpen) closeSearch("toggle");
        else setShowSearch(true);
      }}
      title={
        search.isSearchable === false
          ? (search.searchUnavailableTitle ?? t("viewer.controls.searchUnavailable"))
          : withShortcut(COMMON_SHORTCUTS.SEARCH)
      }
      aria-label={t("common.search.action")}
      aria-expanded={useDesktopSearchOverlay ? searchSurfaceOpen : undefined}
      size="medium"
      disabled={controlsDisabled || (search.isSearchable === false && !(useDesktopSearchOverlay && searchSurfaceOpen))}
    >
      <Search />
    </IconButton>
  );
  const deleteAction = actions?.find((action) => action.placement === "delete");
  const deleteDisabled = controlsDisabled || !deleteAction || deleteAction.disabled;

  return (
    <Box
      sx={{
        position: "relative",
        width: "100%",
        bgcolor: toolbarBackground,
        color: toolbarText,
        [FOCUS_COLOR_CSS_VARIABLE]: toolbarText,
        display: "flex",
        alignItems: "center",
        gap: isMobile ? theme.spacing(0.5) : theme.spacing(2),
        minHeight: isMobile ? `${TOOLBAR_HEIGHT.MOBILE_PX}px` : `${TOOLBAR_HEIGHT.DESKTOP_PX}px`,
        paddingTop: isMobile ? `calc(${theme.spacing(1)} + env(safe-area-inset-top, 0px))` : 0,
        paddingBottom: isMobile ? theme.spacing(1) : 0,
        px: isMobile ? 0 : { sm: 1, md: 2 },
        zIndex: Z_INDEX.VIEWER_TOOLBAR,
        boxSizing: "border-box",
      }}
    >
      {isMobile && (
        <PhoneViewerToolbar
          filename={filename}
          commands={mobileCommands}
          reserveMore={Boolean(config.search || search || config.download || config.rotation || config.share || mobileCommands.length)}
          reserveSave={reserveSave}
          showClose={showCloseButton}
          onClose={onClose}
          toolbarText={toolbarText}
          status={phoneStatus}
          contentRef={contentRef}
          findOpen={searchSurfaceOpen}
          controlsPending={controlsPending}
          position={
            config.pageNavigation && pageNavigation ? (
              <PhonePdfPageJump
                navigation={pageNavigation}
                disabled={controlsDisabled}
                pending={controlsPending}
                focusBackground={toolbarForegrounds.border}
                contentRef={contentRef}
              />
            ) : navigation && (navigation.totalItems > 1 || navigation.reservePosition) ? (
              <Typography
                component="span"
                sx={{
                  ...phoneViewerPositionSx,
                  boxSizing: "content-box",
                  minWidth: `${String(navigation.totalItems).length * 2 + 1}ch`,
                  visibility: navigation.totalItems > 1 ? undefined : "hidden",
                }}
              >
                <bdi dir="ltr">
                  {(navigation.displayedIndex ?? navigation.currentIndex) + 1}/{navigation.totalItems}
                </bdi>
              </Typography>
            ) : undefined
          }
        />
      )}
      <Box
        sx={{
          display: isMobile ? "contents" : "flex",
          alignItems: "center",
          flexWrap: isMobile && showSearch ? "wrap" : "nowrap",
          gap: isMobile ? 0.5 : { sm: 0.5, md: 2 },
          flex: 1,
          minWidth: 0,
          ...(!isMobile && {
            "& .MuiIconButton-sizeMedium": { p: { sm: 0.75, md: 1 }, flexShrink: 0 },
            ...(controlsPending && { "& .MuiIconButton-root.Mui-disabled:not([data-page-boundary])": { color: "inherit" } }),
          }),
        }}
      >
        {!isMobile && (
          <Box
            sx={{
              flex: 1,
              minWidth: 0,
              display: "flex",
              alignItems: "center",
              gap: isMobile ? theme.spacing(0.75) : theme.spacing(1),
            }}
          >
            <Typography
              component="span"
              variant={isMobile ? "body2" : "h6"}
              title={filename}
              sx={{
                flexShrink: 1,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: RESPONSIVE_FONT_SIZE.BODY,
                minWidth: 0,
              }}
            >
              {filename}
            </Typography>

            {filenameAdornment && (
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  flexShrink: 0,
                }}
              >
                {filenameAdornment}
              </Box>
            )}

            {navigation && (navigation.totalItems > 1 || navigation.reservePosition) && (
              <Typography
                component="span"
                variant="caption"
                sx={{
                  color: toolbarForegrounds.muted,
                  fontSize: RESPONSIVE_FONT_SIZE.CAPTION,
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  fontVariantNumeric: "tabular-nums",
                  minWidth: `${String(navigation.totalItems).length * 2 + 3}ch`,
                  textAlign: "end",
                  visibility: navigation.totalItems > 1 ? undefined : "hidden",
                }}
              >
                {(navigation.displayedIndex ?? navigation.currentIndex) + 1} / {navigation.totalItems}
              </Typography>
            )}
          </Box>
        )}

        {/* Gallery navigation */}
        {config.navigation && navigation && (navigation.totalItems > 1 || navigation.reservePosition) && !isMobile && (
          <>
            <IconButton
              color="inherit"
              onClick={navigation.onPrevious}
              disabled={navigationDisabled || navigation.currentIndex === 0}
              title={withShortcut(COMMON_SHORTCUTS.PREVIOUS_ARROW)}
              aria-label={t("viewer.controls.previous")}
              size={isMobile ? "small" : "medium"}
              sx={{
                visibility: navigation.totalItems > 1 ? undefined : "hidden",
                "&.Mui-disabled": {
                  color: toolbarForegrounds.disabled,
                },
              }}
            >
              <ArrowBack fontSize={isMobile ? "small" : "medium"} />
            </IconButton>

            <IconButton
              color="inherit"
              onClick={navigation.onNext}
              disabled={navigationDisabled || navigation.currentIndex === navigation.totalItems - 1}
              title={withShortcut(COMMON_SHORTCUTS.NEXT_ARROW)}
              aria-label={t("viewer.controls.next")}
              size={isMobile ? "small" : "medium"}
              sx={{
                visibility: navigation.totalItems > 1 ? undefined : "hidden",
                "&.Mui-disabled": {
                  color: toolbarForegrounds.disabled,
                },
              }}
            >
              <ArrowForward fontSize={isMobile ? "small" : "medium"} />
            </IconButton>
          </>
        )}

        {/* Page navigation (for PDFs) */}
        {!isMobile && config.pageNavigation && pageNavigation && (
          <Box
            component="form"
            onSubmit={handlePageInputSubmit}
            sx={{
              display: "flex",
              alignItems: "center",
              flexShrink: 0,
              gap: { sm: 0.5, md: 1 },
            }}
          >
            <IconButton
              color="inherit"
              onClick={handlePreviousPage}
              type="button"
              disabled={pageControlsDisabled || previousPageUnavailable}
              data-page-boundary={previousPageUnavailable || undefined}
              title={withShortcut(COMMON_SHORTCUTS.PAGE_UP)}
              aria-label={t("viewer.controls.previousPage")}
              size={isMobile ? "small" : "medium"}
              sx={{
                "&.Mui-disabled": {
                  color: toolbarForegrounds.disabled,
                },
              }}
            >
              <ArrowBack fontSize={isMobile ? "small" : "medium"} />
            </IconButton>

            {renderPageField()}

            <Typography
              variant="body2"
              dir="ltr"
              title={pageNavigation.totalPages ? String(pageNavigation.totalPages) : undefined}
              sx={{
                width: `${PAGE_INPUT.TOTAL_WIDTH_DESKTOP_CH}ch`,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              / {pageNavigation.totalPages || PAGE_INPUT.UNKNOWN_TOTAL_LABEL}
            </Typography>

            <IconButton
              color="inherit"
              onClick={handleNextPage}
              type="button"
              disabled={pageControlsDisabled || nextPageUnavailable}
              data-page-boundary={nextPageUnavailable || undefined}
              title={withShortcut(COMMON_SHORTCUTS.PAGE_DOWN)}
              aria-label={t("viewer.controls.nextPage")}
              size={isMobile ? "small" : "medium"}
              sx={{
                "&.Mui-disabled": {
                  color: toolbarForegrounds.disabled,
                },
              }}
            >
              <ArrowForward fontSize={isMobile ? "small" : "medium"} />
            </IconButton>
          </Box>
        )}

        {/* Zoom controls - desktop only, mobile uses pinch-to-zoom */}
        {config.zoom && zoom && !isMobile && (
          <Box sx={{ display: "flex", gap: 0 }}>
            <IconButton
              color="inherit"
              onClick={zoom.onZoomOut}
              disabled={controlsDisabled}
              title={withShortcut(VIEWER_SHORTCUTS.ZOOM_OUT)}
              aria-label={t("viewer.controls.zoomOut")}
              size="medium"
            >
              <ZoomOut />
            </IconButton>

            <IconButton
              color="inherit"
              onClick={zoom.onZoomIn}
              disabled={controlsDisabled}
              title={withShortcut(VIEWER_SHORTCUTS.ZOOM_IN)}
              aria-label={t("viewer.controls.zoomIn")}
              size="medium"
            >
              <ZoomIn />
            </IconButton>
          </Box>
        )}

        {/* Rotation controls */}
        {!isMobile && config.rotation && rotation && (
          <Box sx={{ display: "flex", gap: 0 }}>
            {!isMobile && (
              <IconButton
                color="inherit"
                onClick={rotation.onRotateLeft}
                disabled={controlsDisabled}
                title={withShortcut(VIEWER_SHORTCUTS.ROTATE_LEFT)}
                aria-label={t("viewer.controls.rotateLeft")}
                size="medium"
              >
                <RotateLeft />
              </IconButton>
            )}

            <IconButton
              color="inherit"
              onClick={rotation.onRotateRight}
              disabled={controlsDisabled}
              title={withShortcut(VIEWER_SHORTCUTS.ROTATE_RIGHT)}
              aria-label={t("viewer.controls.rotateRight")}
              size={isMobile ? "small" : "medium"}
            >
              <RotateRight fontSize={isMobile ? "small" : "medium"} />
            </IconButton>
          </Box>
        )}

        {useDesktopSearchOverlay && searchButton}
        {config.search &&
          search &&
          (showSearch ? (
            <ViewerFindScope
              active={isMobile}
              onClose={() => closeSearch("escape")}
              onFocus={() => {
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
              }}
              search={search}
            >
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  flexWrap: searchUnavailable ? "wrap" : undefined,
                  gap: 1.5,
                  flexShrink: 0,
                  minWidth: 0,
                  ...(isMobile || useDesktopSearchOverlay
                    ? {
                        position: "absolute",
                        insetInline: 0,
                        top: "100%",
                        p: 1,
                        bgcolor: toolbarBackground,
                        boxShadow: 4,
                        ...(isMobile
                          ? { "& .MuiIconButton-root": { width: PHONE_VIEWER_TOUCH_TARGET_PX, height: PHONE_VIEWER_TOUCH_TARGET_PX } }
                          : { insetInlineStart: "auto", width: "min(100%, 360px)", zIndex: 1 }),
                      }
                    : { width: "320px", maxWidth: "360px" }),
                }}
              >
                <TextField
                  value={search.searchText}
                  onChange={(e) => search.onSearchChange(e.target.value)}
                  disabled={controlsDisabled}
                  onKeyDown={(e) => {
                    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
                    if (e.key === "Enter" && search.onSearchNext) {
                      e.preventDefault();
                      search.onSearchNext();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      closeSearch("escape");
                    }
                  }}
                  placeholder={t("common.search.placeholder")}
                  size="small"
                  inputRef={searchInputRef}
                  slotProps={{
                    htmlInput: {
                      [VIEWER_SEARCH_INPUT_ATTRIBUTE]: "true",
                      readOnly: searchUnavailable,
                      ...(isMobile && { "aria-label": t("viewer.edit.find") }),
                    },
                  }}
                  sx={{
                    flex: 1,
                    minWidth: 0,
                    "& .MuiInputBase-root": {
                      color: toolbarText,
                      fontSize: "0.875rem",
                    },
                    "& .MuiOutlinedInput-notchedOutline": {
                      borderColor: toolbarForegrounds.border,
                    },
                    "&:hover .MuiOutlinedInput-notchedOutline": {
                      borderColor: toolbarForegrounds.borderHover,
                    },
                    ...focusedFieldSx,
                    "& .MuiInputBase-input::placeholder": {
                      color: toolbarForegrounds.muted,
                      opacity: 1,
                    },
                  }}
                />

                <Box
                  sx={{
                    display: "flex",
                    alignItems: "center",
                    gap: 0.25,
                    flexShrink: 0,
                  }}
                >
                  <Box sx={{ position: "relative" }}>
                    <Typography
                      variant="caption"
                      sx={{
                        display: "block",
                        whiteSpace: "nowrap",
                        minWidth: "4ch",
                        textAlign: "left",
                        fontVariantNumeric: "tabular-nums",
                        color: canNavigateSearch ? toolbarText : toolbarForegrounds.disabled,
                        visibility: search.status ? "hidden" : undefined,
                      }}
                    >
                      {currentMatch} / {searchMatches}
                    </Typography>
                    {pendingSearchMessage && (
                      <CircularProgress
                        aria-hidden="true"
                        size={FIND_PROGRESS_SPINNER_SIZE}
                        sx={{
                          color: toolbarText,
                          position: "absolute",
                          insetBlock: 0,
                          insetInlineStart: 0,
                          marginBlock: "auto",
                          "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } },
                        }}
                      />
                    )}
                  </Box>

                  <IconButton
                    color="inherit"
                    onClick={search.onSearchPrevious}
                    disabled={controlsDisabled || !search.onSearchPrevious || !canNavigateSearch}
                    title={t("common.search.previousMatch")}
                    aria-label={t("common.search.previousMatch")}
                    size="small"
                    sx={{
                      flexShrink: 0,
                      "&.Mui-disabled": {
                        color: toolbarForegrounds.disabled,
                      },
                    }}
                  >
                    <ArrowBack fontSize="small" />
                  </IconButton>

                  <IconButton
                    color="inherit"
                    onClick={search.onSearchNext}
                    disabled={controlsDisabled || !search.onSearchNext || !canNavigateSearch}
                    title={t("common.search.nextMatch")}
                    aria-label={t("common.search.nextMatch")}
                    size="small"
                    sx={{
                      flexShrink: 0,
                      "&.Mui-disabled": {
                        color: toolbarForegrounds.disabled,
                      },
                    }}
                  >
                    <ArrowForward fontSize="small" />
                  </IconButton>

                  <IconButton
                    color="inherit"
                    onClick={() => {
                      closeSearch("toggle");
                    }}
                    title={t("common.search.closeSearch", { defaultValue: "Close search" })}
                    aria-label={t("common.search.closeSearch", { defaultValue: "Close search" })}
                    size="small"
                    disabled={controlsDisabled}
                    sx={{ flexShrink: 0 }}
                  >
                    <Close fontSize="small" />
                  </IconButton>
                </Box>
                <Typography
                  role="status"
                  aria-live="polite"
                  variant="caption"
                  sx={searchUnavailable ? { flexBasis: "100%" } : visuallyHidden}
                >
                  {search.status?.message}
                </Typography>
              </Box>
            </ViewerFindScope>
          ) : (
            !useDesktopSearchOverlay && searchButton
          ))}

        {/* Download button */}
        {config.download && onDownload && !isMobile && (
          <IconButton
            color="inherit"
            onClick={onDownload}
            title={withShortcut(COMMON_SHORTCUTS.DOWNLOAD)}
            aria-label={t("common.actions.download")}
            size="medium"
            disabled={downloadDisabled}
          >
            <Download />
          </IconButton>
        )}

        {!isMobile && toolbarAccessory}
        {!isMobile &&
          (desktopActions ? (
            <>
              {desktopActions.primary &&
                renderToolbarAction(desktopActions.primary, { keepFocusable: desktopActions.keepPrimaryFocusable })}
              <DesktopViewerActionMenu actions={desktopActions.menu} />
            </>
          ) : (
            <>
              {actions?.filter((action) => !reserveDelete || action.placement !== "delete").map((action) => renderToolbarAction(action))}
              {reserveDelete && (
                <IconButton
                  color="inherit"
                  size="medium"
                  disabled={deleteDisabled && !deleteNavigationPending}
                  aria-disabled={deleteNavigationPending || undefined}
                  onClick={deleteDisabled || deleteNavigationPending ? undefined : deleteAction.onClick}
                  disableTouchRipple={deleteNavigationPending}
                  aria-label={t("fileBrowser.confirmDelete.titleFile")}
                  title={deleteAction && toolbarActionTooltip(deleteAction)}
                  aria-haspopup="dialog"
                  sx={{ "&[aria-disabled='true']": { cursor: "default" } }}
                >
                  <Delete />
                </IconButton>
              )}
            </>
          ))}
        {!isMobile && showCloseButton && closeButton}
      </Box>
      {editorSearchPanel}
    </Box>
  );
};

export default ViewerControls;
