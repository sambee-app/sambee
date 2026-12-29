import { Clear, KeyboardArrowDown, Refresh, Search, UnfoldLess, UnfoldMore } from "@mui/icons-material";
import {
  Box,
  Button,
  CircularProgress,
  Divider,
  IconButton,
  InputAdornment,
  InputBase,
  ListItemText,
  Menu,
  MenuItem,
  Typography,
  useMediaQuery,
  useTheme,
} from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VIEWER_SEARCH_INPUT_ATTRIBUTE, ViewerControls, type ViewerToolbarAction } from "../../components/Viewer/ViewerControls";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { BROWSER_SHORTCUTS, COMMON_SHORTCUTS } from "../../config/keyboardShortcuts";
import {
  KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE,
  useKeyboardShortcutScope,
  useKeyboardShortcuts,
  withShortcut,
} from "../../hooks/useKeyboardShortcuts";
import { getCurrentRegionalLocale } from "../../i18n";
import { useSambeeTheme } from "../../theme";
import { getSecondaryActionStripStyle, secondaryStripButtonSx, secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { FILE_BROWSER_ROW_HEIGHT } from "../../theme/constants";
import { getViewerColors } from "../../theme/viewerStyles";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import type { BaseColumn, BaseDataSource, BaseRow, SortKey } from "../protocol";
import { type CellValue, createCellFormatter } from "../values";
import { BaseRowSheet } from "./BaseRowSheet";
import { BaseTable, type BaseTableHandle, type CellPosition, isEditableColumn, type TableMenuRequest } from "./BaseTable";
import { BASE_TABLE, LOADING_INDICATOR_DELAY_MS, ROW_LINES, SAVING_INDICATOR_DELAY_MS } from "./tableConstants";
import {
  buildTableItems,
  clampColumnWidth,
  createTextMeasurer,
  firstRowItem,
  fittedColumnWidth,
  groupKey,
  HEADER_ITEM,
  initialColumnWidth,
  itemIdentity,
} from "./tableModel";
import { useBaseData } from "./useBaseData";

const TOUCH_MEDIA = "(pointer: coarse)";
const FIRST_CELL: CellPosition = { item: 0, column: 0 };
const NO_GROUPS: ReadonlySet<string> = new Set();
const NO_WIDTHS: Readonly<Record<string, number>> = {};
const TABLE_FONT_SIZE = "14px";
const SEARCH_FIELD_WIDTH_PX = 280;

export interface BaseViewProps {
  filename: string;
  source: BaseDataSource;
  onClose: () => void;
  onOpenNote: (path: string) => void;
}

/** Selecting a header changes the sort: ascending, descending, off. */
function nextSort(sort: readonly SortKey[], columnId: string, add: boolean): readonly SortKey[] {
  const current = sort.find((key) => key.columnId === columnId);
  const next = current ? (current.descending ? null : { columnId, descending: true }) : { columnId, descending: false };
  if (!add) return next ? [next] : [];
  if (!current) return next ? [...sort, next] : sort;
  return sort.flatMap((key) => (key.columnId === columnId ? (next ?? []) : key));
}

/** The toolbar, the view bar, and the table of a base. The viewer shell and the preview page use it. */
export function BaseView({ filename, source, onClose, onOpenNote }: BaseViewProps) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { currentTheme } = useSambeeTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down("sm"));
  const isTouch = useMediaQuery(TOUCH_MEDIA) || isPhone;
  const tableRef = useRef<BaseTableHandle>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const [viewMenuAnchor, setViewMenuAnchor] = useState<HTMLElement | null>(null);
  const focusTableAfterMenu = useRef(false);
  const viewMenuScope = useKeyboardShortcutScope(viewMenuAnchor !== null);
  const [message, setMessage] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const data = useBaseData({
    source,
    onCellSaved: (column) => setSavedMessage(t("bases.edit.saved", { column })),
  });
  const { view, base } = data;
  const columns = view?.settings.columns ?? [];
  const { rows, unsaved } = data;
  const result = view?.result;

  const [viewId, setViewId] = useState<string | null>(null);
  const [sort, setSort] = useState<readonly SortKey[] | null>(null);
  const [search, setSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [active, setActive] = useState<CellPosition>(FIRST_CELL);
  const [collapsedGroups, setCollapsedGroups] = useState(NO_GROUPS);
  const [userWidths, setUserWidths] = useState(NO_WIDTHS);
  const [menu, setMenu] = useState<TableMenuRequest | null>(null);
  const [sheetRowId, setSheetRowId] = useState<string | null>(null);
  const [showLoading, setShowLoading] = useState(false);

  const activeViewId = viewId ?? base?.views[0]?.id ?? null;
  const activeView = base?.views.find(({ id }) => id === activeViewId);
  const format = useMemo(() => createCellFormatter(getCurrentRegionalLocale()), []);
  const measure = useMemo(() => createTextMeasurer(`${TABLE_FONT_SIZE} ${theme.typography.fontFamily}`), [theme]);
  const { items, groupPositions } = useMemo(
    () => buildTableItems(result?.order ?? new Uint32Array(), result?.groups ?? null, collapsedGroups),
    [result?.order, result?.groups, collapsedGroups]
  );

  // The first widths stay the same when more rows arrive.
  const firstWidths = useRef<{ viewId: string; widths: Record<string, number> }>({ viewId: "", widths: {} });
  const widths = useMemo(() => {
    if (!view) return [];
    if (firstWidths.current.viewId !== view.viewId) firstWidths.current = { viewId: view.viewId, widths: {} };
    const known = firstWidths.current.widths;
    return view.settings.columns.map((column, index) => {
      const chosen = userWidths[column.id] ?? column.width;
      if (chosen !== undefined) return chosen;
      if (view.rows.length === 0) return known[column.id] ?? BASE_TABLE.MIN_COLUMN_WIDTH_PX;
      const summary = view.result.summaries[column.id];
      const summaryText = summary ? `${t(`bases.summary.${summary.kind}`)} ${format(summary.value)}` : "";
      const width = known[column.id] ?? initialColumnWidth(column, index, view.rows, summaryText, format, measure);
      known[column.id] = width;
      return width;
    });
  }, [view, userWidths, format, measure, t]);
  const surfaceWidth = useElementWidth(surfaceRef);
  const shownWidths = useMemo(() => {
    const maximum = surfaceWidth * BASE_TABLE.NAME_MAX_SHARE_COMPACT;
    return isPhone && maximum > 0 ? widths.map((width, index) => (index === 0 ? Math.min(width, Math.floor(maximum)) : width)) : widths;
  }, [widths, isPhone, surfaceWidth]);

  const lines = ROW_LINES[view?.settings.rowHeight ?? "short"];
  const rowHeight =
    (isTouch ? FILE_BROWSER_ROW_HEIGHT.TOUCH_PX : FILE_BROWSER_ROW_HEIGHT.DESKTOP_PX) + (lines - 1) * BASE_TABLE.LINE_HEIGHT_PX;
  const headerHeight = isTouch ? BASE_TABLE.HEADER_HEIGHT_TOUCH_PX : BASE_TABLE.HEADER_HEIGHT_PX;

  useEffect(() => {
    if (!data.loading) return setShowLoading(false);
    const timer = setTimeout(() => setShowLoading(true), LOADING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [data.loading]);

  const failedCells = useMemo(() => new Map([...unsaved].filter(([, { failed }]) => failed)), [unsaved]);
  const isSaving = unsaved.size > failedCells.size;
  const [showSaving, setShowSaving] = useState(false);
  useEffect(() => {
    if (!isSaving) return setShowSaving(false);
    const timer = setTimeout(() => setShowSaving(true), SAVING_INDICATOR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isSaving]);

  const hasTable = view !== null;
  useEffect(() => {
    if (hasTable) tableRef.current?.focus();
  }, [hasTable]);

  // A new order can move the current line, or remove it. Then the nearest line becomes the current one.
  const activeIdentity = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a new order moves the current cell.
  useEffect(() => {
    setActive((current) => {
      if (current.item === HEADER_ITEM) return current;
      if (activeIdentity.current === null) return { ...current, item: firstRowItem(items) };
      const item = items.findIndex((value) => itemIdentity(value, rows, result?.groups ?? null) === activeIdentity.current);
      return { ...current, item: item >= 0 ? item : Math.max(0, Math.min(current.item, items.length - 1)) };
    });
  }, [items]);

  const changeQuery = (change: { viewId?: string; sort?: readonly SortKey[] | null; search?: string }) => {
    const next = { viewId: activeViewId ?? "", sort, search, ...change };
    setSort(next.sort);
    setSearch(next.search);
    data.markUserWork();
    data.runQuery({ ...next, search: next.search.trim() });
    tableRef.current?.scrollToTop();
  };
  const changeView = (id: string) => {
    focusTableAfterMenu.current = true;
    setViewMenuAnchor(null);
    setViewId(id);
    setUserWidths(NO_WIDTHS);
    setCollapsedGroups(NO_GROUPS);
    setActive(FIRST_CELL);
    activeIdentity.current = null;
    changeQuery({ viewId: id, sort: null });
  };
  const shownSort = result?.sort ?? [];
  const changeSort = (columnId: string, add: boolean) => changeQuery({ sort: nextSort(shownSort, columnId, add) });
  const resizeColumn = (columnId: string, width: number) => {
    data.markUserWork();
    setUserWidths((current) => ({ ...current, [columnId]: clampColumnWidth(width) }));
  };
  const fitColumn = (columnId: string) => {
    const index = columns.findIndex(({ id }) => id === columnId);
    const column = columns[index];
    if (column) resizeColumn(columnId, fittedColumnWidth(column, index, rows, format, measure));
  };
  const toggleGroup = (key: string) => {
    data.markUserWork();
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const editCell = (row: BaseRow, index: number, value: CellValue) => {
    const column = columns[index];
    if (!column) return;
    data.markUserWork();
    // The same text again is not announced, for example for two edits in the same column.
    setSavedMessage("");
    data.editCell(row.id, index, column.id, value);
  };
  const refuseEdit = (column: BaseColumn) =>
    setMessage(t(column.source === "formula" ? "bases.edit.readOnlyFormula" : "bases.edit.readOnlyFile", { column: column.label }));
  const moveActive = (position: CellPosition) => {
    data.markUserWork();
    setMessage("");
    setActive(position);
    activeIdentity.current = itemIdentity(items[position.item], rows, result?.groups ?? null);
  };

  const openSearch = () => {
    setSearchOpen(true);
    // The field is not in the page before the next render.
    requestAnimationFrame(() => searchRef.current?.select());
  };
  const closeSearch = () => {
    setSearchOpen(false);
    if (search) changeQuery({ search: "" });
    tableRef.current?.focus();
  };

  const isChanged = sort !== null || userWidths !== NO_WIDTHS || collapsedGroups.size > 0;
  const resetView = () => {
    setUserWidths(NO_WIDTHS);
    setCollapsedGroups(NO_GROUPS);
    changeQuery({ sort: null });
    tableRef.current?.focus();
  };

  useKeyboardShortcuts({
    shortcuts: [
      { ...COMMON_SHORTCUTS.SEARCH, handler: openSearch },
      { ...BROWSER_SHORTCUTS.REFRESH, allowInInput: true, handler: data.refresh },
      { ...COMMON_SHORTCUTS.CLOSE, handler: () => (searchOpen ? closeSearch() : onClose()) },
    ],
    active: sheetRowId === null,
  });

  const groupKeys = result?.groups?.map((group) => groupKey(group.value)) ?? [];
  const groupActions: ViewerToolbarAction[] =
    groupKeys.length > 0
      ? [
          {
            id: "collapse-groups",
            label: t("bases.actions.collapseGroups"),
            icon: <UnfoldLess />,
            onClick: () => setCollapsedGroups(new Set(groupKeys)),
          },
          {
            id: "expand-groups",
            label: t("bases.actions.expandGroups"),
            icon: <UnfoldMore />,
            onClick: () => setCollapsedGroups(NO_GROUPS),
          },
        ]
      : [];
  const refreshAction: ViewerToolbarAction = { id: "refresh", label: t("bases.refresh"), icon: <Refresh />, onClick: data.refresh };
  const { toolbarBg, toolbarText } = getViewerColors(currentTheme, "markdown");
  const resultCount = result?.order.length ?? 0;
  const status = data.progress
    ? t("bases.reading", { read: formatLocalizedNumber(data.progress.read), total: formatLocalizedNumber(data.progress.total) })
    : base && result
      ? t("bases.results", { count: resultCount, countText: formatLocalizedNumber(resultCount), scope: base.scope })
      : data.loading
        ? t("bases.opening")
        : "";
  const lastFailed = [...failedCells.values()].at(-1);
  const saveNotice = lastFailed ? t("bases.edit.notSaved", { column: lastFailed.columnLabel }) : showSaving ? t("bases.edit.saving") : "";
  const notice = message || saveNotice;
  const emptyMessage =
    view && resultCount === 0 && !data.loading ? (search ? t("bases.states.noMatches", { search }) : t("bases.states.filtered")) : null;
  const sheetRow = rows.find(({ id }) => id === sheetRowId) ?? null;

  return (
    <Box
      ref={surfaceRef}
      dir={i18n.dir()}
      sx={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, bgcolor: "background.default" }}
    >
      <ViewerControls
        filename={filename}
        config={{}}
        onClose={onClose}
        toolbarBackground={toolbarBg}
        toolbarText={toolbarText}
        toolbarAccessory={
          <>
            <IconButton
              color="inherit"
              onClick={() => (searchOpen ? closeSearch() : openSearch())}
              aria-label={t("common.search.action")}
              aria-expanded={searchOpen}
              title={withShortcut(COMMON_SHORTCUTS.SEARCH)}
            >
              <Search />
            </IconButton>
            <IconButton
              color="inherit"
              onClick={data.refresh}
              aria-label={t("bases.refresh")}
              title={withShortcut(BROWSER_SHORTCUTS.REFRESH)}
            >
              <Refresh />
            </IconButton>
          </>
        }
        desktopActions={groupActions.length > 0 ? { menu: groupActions } : undefined}
        phoneActions={[
          { id: "search", label: t("common.search.action"), icon: <Search />, onClick: openSearch, opens: "find" },
          refreshAction,
          ...groupActions,
        ]}
      />

      <Box
        sx={(current) => ({
          ...getSecondaryActionStripStyle(current),
          display: "flex",
          alignItems: "center",
          flexWrap: isPhone && searchOpen ? "wrap" : "nowrap",
          gap: 1,
          minHeight: isTouch ? 48 : 40,
          boxSizing: "border-box",
          flexShrink: 0,
        })}
      >
        {activeView && (
          <Button
            onClick={(event) => setViewMenuAnchor(event.currentTarget)}
            aria-haspopup="menu"
            aria-expanded={viewMenuAnchor !== null}
            aria-label={t("bases.openView", { name: activeView.name })}
            endIcon={<KeyboardArrowDown />}
            sx={[secondaryStripButtonSx as object, { flexShrink: 1, minHeight: isTouch ? 44 : 28, "& .MuiButton-endIcon": { ms: 0.5 } }]}
          >
            <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {activeView.name}
            </Box>
          </Button>
        )}
        {data.failed && view && (
          <Box role="alert" sx={{ display: "flex", alignItems: "center", gap: 0.5, minWidth: 0 }}>
            <Typography variant="body2" noWrap title={t("bases.states.updateFailed")}>
              {t("bases.states.updateFailed")}
            </Typography>
            <Button
              size="small"
              color="inherit"
              variant="outlined"
              onClick={data.refresh}
              sx={{ flexShrink: 0, minHeight: isTouch ? 44 : 28 }}
            >
              {t("common.actions.retry")}
            </Button>
          </Box>
        )}
        {data.waiting && (
          <Box role="status" sx={{ display: "flex", alignItems: "center", gap: 0.5, flexShrink: 0 }}>
            <Typography variant="body2">{t("bases.newResults")}</Typography>
            <Button
              size="small"
              color="inherit"
              variant="outlined"
              onClick={() => {
                data.showWaiting();
                tableRef.current?.focus();
              }}
              sx={{ minHeight: isTouch ? 44 : 28 }}
            >
              {t("bases.update")}
            </Button>
          </Box>
        )}
        <Typography role="status" variant="body2" noWrap sx={{ flex: 1, minWidth: 0, ...(isPhone && !notice ? visuallyHidden : {}) }}>
          {notice}
        </Typography>
        {searchOpen && (
          <InputBase
            inputRef={searchRef}
            autoFocus
            value={search}
            onChange={(event) => changeQuery({ search: event.target.value })}
            placeholder={t("common.search.placeholder")}
            onKeyDown={(event: KeyboardEvent) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") closeSearch();
              else if (event.key === "Enter" || event.key === "ArrowDown") tableRef.current?.focus();
              else return;
              event.preventDefault();
              event.stopPropagation();
            }}
            inputProps={{ "aria-label": t("bases.searchLabel"), [VIEWER_SEARCH_INPUT_ATTRIBUTE]: "true" }}
            startAdornment={
              <InputAdornment position="start">
                <Search fontSize="small" />
              </InputAdornment>
            }
            endAdornment={
              <IconButton size="small" onClick={closeSearch} aria-label={t("common.search.clear")}>
                <Clear fontSize="small" />
              </IconButton>
            }
            sx={{
              order: isPhone ? 1 : 0,
              flex: isPhone ? "1 0 100%" : `0 1 ${SEARCH_FIELD_WIDTH_PX}px`,
              minHeight: isTouch ? 44 : 28,
              px: 1,
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              bgcolor: "background.paper",
              color: "text.primary",
              fontSize: isTouch ? 16 : 14,
              "&.Mui-focused": { borderColor: "primary.main" },
            }}
          />
        )}
        {isChanged && (
          <Button size="small" color="inherit" onClick={resetView} sx={{ flexShrink: 0, minHeight: isTouch ? 44 : 28 }}>
            {t("bases.resetView")}
          </Button>
        )}
        {showLoading && !data.progress && (
          <CircularProgress
            size={16}
            aria-label={t("bases.updating")}
            sx={{ flexShrink: 0, "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } } }}
          />
        )}
        {(view || showLoading) && (
          <Typography variant="body2" noWrap title={status} sx={{ flexShrink: 1, minWidth: 0, fontVariantNumeric: "tabular-nums" }}>
            {status}
          </Typography>
        )}
        {/* The table shows the new value, so a visible message for each save is not necessary. */}
        <Box role="status" sx={visuallyHidden}>
          {savedMessage}
        </Box>
        {/* Progress steps are too many to announce. */}
        <Box role="status" sx={visuallyHidden}>
          {!data.loading && status}
        </Box>
      </Box>

      <Box sx={{ position: "relative", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {view && result && (
          <BaseTable
            ref={tableRef}
            label={t("bases.tableLabel", { view: activeView?.name ?? filename })}
            columns={columns}
            rows={rows}
            items={items}
            resultCount={resultCount}
            groupPositions={groupPositions}
            groups={result.groups}
            collapsedGroups={collapsedGroups}
            summaries={result.summaries}
            sort={shownSort}
            widths={shownWidths}
            rowHeight={rowHeight}
            headerHeight={headerHeight}
            lines={lines}
            search={search.trim().toLowerCase()}
            format={format}
            measure={measure}
            failedCells={failedCells}
            active={active}
            opensRowOnTap={isPhone}
            onActiveChange={moveActive}
            onSort={changeSort}
            onToggleGroup={toggleGroup}
            onOpenRow={(row) => onOpenNote(row.id)}
            onShowRow={(row) => setSheetRowId(row.id)}
            onFollowLink={onOpenNote}
            onEdit={editCell}
            onEditRefused={refuseEdit}
            onUndo={data.undoEdit}
            onResize={resizeColumn}
            onFitColumn={fitColumn}
            onMenu={setMenu}
          />
        )}
        {data.failed && !view && (
          <Box role="alert" sx={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 1, p: 4, textAlign: "center" }}>
            <Typography>{t("bases.states.openFailed")}</Typography>
            <Button color="inherit" variant="outlined" onClick={data.refresh}>
              {t("common.actions.retry")}
            </Button>
          </Box>
        )}
        {emptyMessage && (
          <Box
            sx={{
              position: "absolute",
              inset: `${headerHeight + 32}px 0 auto`,
              px: 2,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 1,
              textAlign: "center",
            }}
          >
            <Typography sx={{ color: "text.secondary", overflowWrap: "anywhere" }}>{emptyMessage}</Typography>
            {search && (
              <Button color="inherit" variant="outlined" onClick={closeSearch}>
                {t("common.search.clear")}
              </Button>
            )}
          </Box>
        )}
      </Box>

      <Menu
        open={viewMenuAnchor !== null}
        anchorEl={viewMenuAnchor}
        container={viewerFullscreenContainer}
        onClose={() => setViewMenuAnchor(null)}
        onKeyDown={(event) => event.stopPropagation()}
        slotProps={{
          paper: { sx: secondaryToolbarMenuPaperSx },
          list: { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: viewMenuScope } as object,
          transition: {
            onExited: () => {
              if (focusTableAfterMenu.current) tableRef.current?.focus();
              focusTableAfterMenu.current = false;
            },
          },
        }}
      >
        {base?.views.map(({ id, name }) => (
          <MenuItem key={id} selected={id === activeViewId} onClick={() => changeView(id)}>
            {name}
          </MenuItem>
        ))}
      </Menu>
      <BaseTableMenu
        request={menu}
        column={columns[menu?.position.column ?? -1]}
        row={rows[items[menu?.position.item ?? -1] ?? -1]}
        sort={shownSort}
        width={shownWidths[menu?.position.column ?? -1] ?? 0}
        onClose={() => setMenu(null)}
        onSort={(next) => changeQuery({ sort: next })}
        onFit={fitColumn}
        onResize={resizeColumn}
        onOpenNote={(row) => onOpenNote(row.id)}
        onCopy={(row, index) => void navigator.clipboard?.writeText(format(row.cells[index] ?? null))}
        onEdit={(position) => tableRef.current?.startEditing(position)}
      />
      <BaseRowSheet
        row={sheetRow}
        rows={rows}
        columns={columns}
        failedCells={failedCells}
        format={format}
        onClose={() => setSheetRowId(null)}
        onOpenRow={(row) => {
          setSheetRowId(null);
          onOpenNote(row.id);
        }}
        onEdit={editCell}
      />
    </Box>
  );
}

interface BaseTableMenuProps {
  request: TableMenuRequest | null;
  column: BaseColumn | undefined;
  row: BaseRow | undefined;
  sort: readonly SortKey[];
  width: number;
  onClose: () => void;
  onSort: (sort: readonly SortKey[]) => void;
  onFit: (columnId: string) => void;
  onResize: (columnId: string, width: number) => void;
  onOpenNote: (row: BaseRow) => void;
  onCopy: (row: BaseRow, column: number) => void;
  onEdit: (position: CellPosition) => void;
}

/** The menu of a column header or of a row. */
function BaseTableMenu({
  request,
  column,
  row,
  sort,
  width,
  onClose,
  onSort,
  onFit,
  onResize,
  onOpenNote,
  onCopy,
  onEdit,
}: BaseTableMenuProps) {
  const { t, i18n } = useTranslation();
  const scope = useKeyboardShortcutScope(request !== null);
  // The menu returns the focus to the table when it closes. An action can move the focus only after that.
  const pendingAction = useRef<(() => void) | null>(null);
  const run = (action: () => void) => () => {
    pendingAction.current = action;
    onClose();
  };
  const position = request?.position;
  const sortKey = sort.find((key) => key.columnId === column?.id);
  const entries: { id: string; label: string; action: () => void; keepOpen?: boolean; selected?: boolean; separated?: boolean }[] = [];
  if (position?.item === HEADER_ITEM && column) {
    const { id } = column;
    entries.push(
      {
        id: "ascending",
        label: t("bases.column.sortAscending"),
        action: () => onSort([{ columnId: id, descending: false }]),
        selected: sortKey?.descending === false,
      },
      {
        id: "descending",
        label: t("bases.column.sortDescending"),
        action: () => onSort([{ columnId: id, descending: true }]),
        selected: sortKey?.descending === true,
      }
    );
    if (sortKey) {
      entries.push({ id: "remove", label: t("bases.column.removeSort"), action: () => onSort(sort.filter((key) => key !== sortKey)) });
    }
    entries.push(
      { id: "fit", label: t("bases.column.fit"), action: () => onFit(id), separated: true },
      { id: "wider", label: t("bases.column.wider"), action: () => onResize(id, width + BASE_TABLE.RESIZE_STEP_PX), keepOpen: true },
      { id: "narrower", label: t("bases.column.narrower"), action: () => onResize(id, width - BASE_TABLE.RESIZE_STEP_PX), keepOpen: true }
    );
  } else if (position && column && row) {
    entries.push(
      { id: "open", label: t("bases.actions.openNote"), action: () => onOpenNote(row) },
      { id: "copy", label: t("bases.actions.copyCell"), action: () => onCopy(row, position.column) }
    );
    if (isEditableColumn(column)) entries.push({ id: "edit", label: t("bases.actions.editCell"), action: () => onEdit(position) });
  }

  return (
    <Menu
      open={request !== null && entries.length > 0}
      onClose={onClose}
      container={viewerFullscreenContainer}
      dir={i18n.dir()}
      anchorReference="anchorPosition"
      anchorPosition={request?.anchor}
      transitionDuration={0}
      onKeyDown={(event) => event.stopPropagation()}
      slotProps={{
        paper: { sx: secondaryToolbarMenuPaperSx },
        list: { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope } as object,
        transition: {
          onExited: () => {
            const action = pendingAction.current;
            pendingAction.current = null;
            action?.();
          },
        },
      }}
    >
      {entries.flatMap(({ id, label, action, keepOpen, selected, separated }) => [
        ...(separated ? [<Divider key={`${id}-separator`} />] : []),
        <MenuItem key={id} selected={selected} onClick={keepOpen ? action : run(action)}>
          <ListItemText primary={label} />
        </MenuItem>,
      ])}
    </Menu>
  );
}

function useElementWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
