import { Article, Keyboard, Refresh, RestartAlt, Search, UnfoldLess, UnfoldMore } from "@mui/icons-material";
import { Box, Button, CircularProgress, IconButton, Typography, useMediaQuery, useTheme } from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardShortcutsHelp } from "../../components/KeyboardShortcutsHelp";
import { ViewerCommandPalette } from "../../components/Viewer/ViewerCommandPalette";
import { ViewerControls, type ViewerToolbarAction } from "../../components/Viewer/ViewerControls";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { BASE_TABLE_SHORTCUTS, BROWSER_SHORTCUTS, COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import type { ViewerCommand } from "../../config/viewerCommands";
import { type KeyboardShortcut, useKeyboardShortcuts, withShortcut } from "../../hooks/useKeyboardShortcuts";
import { getCurrentRegionalLocale } from "../../i18n";
import { useSambeeTheme } from "../../theme";
import { getSecondaryActionStripStyle } from "../../theme/commonStyles";
import { FILE_BROWSER_ROW_HEIGHT } from "../../theme/constants";
import { getViewerColors } from "../../theme/viewerStyles";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import type { BaseColumn, BaseDataSource, BaseRow, BaseStatus, SortKey } from "../protocol";
import { type CellValue, createCellFormatter } from "../values";
import { BaseSearchField, BaseViewMenu } from "./BaseBarControls";
import { BaseBarNotice, BaseSaveNotice } from "./BaseBarNotice";
import { BaseNotices } from "./BaseNotices";
import { BaseProblemPanel, CenteredMessage } from "./BaseProblemPanel";
import { BaseRowSheet } from "./BaseRowSheet";
import { BaseTable, type BaseTableHandle, type CellPosition, type ScrollPosition, type TableMenuRequest } from "./BaseTable";
import { BaseTableMenu, CellTypeMenu } from "./BaseTableMenu";
import {
  cellText,
  describeProblem,
  describeRefusal,
  describeUpdateProblem,
  isLimitProblem,
  noteName,
  scopeName,
  withColumnLabel,
} from "./baseText";
import { BASE_TABLE, LOADING_INDICATOR_DELAY_MS, ROW_LINES, SAVING_INDICATOR_DELAY_MS } from "./tableConstants";
import {
  buildTableItems,
  createTextMeasurer,
  type EditRefusal,
  firstRowItem,
  groupKey,
  HEADER_ITEM,
  isGroupItem,
  itemIdentity,
} from "./tableModel";
import { type BaseDataMemory, useBaseData } from "./useBaseData";
import { type ColumnWidthMemory, useColumnWidths } from "./useColumnWidths";

const TOUCH_MEDIA = "(pointer: coarse)";
const FIRST_CELL: CellPosition = { item: 0, column: 0 };
const START: ScrollPosition = { left: 0, top: 0 };
const NO_GROUPS: ReadonlySet<string> = new Set();
const NO_COLUMNS: readonly BaseColumn[] = [];
const NO_ORDER = new Uint32Array();
const TABLE_FONT_SIZE = "14px";

/** Everything that the user sees in the table. With it, the table looks the same when the user returns from a note. */
export interface BaseViewMemory {
  data: BaseDataMemory;
  widths: ColumnWidthMemory;
  searchOpen: boolean;
  active: CellPosition;
  activeIdentity: string | null;
  collapsedGroups: ReadonlySet<string>;
  scroll: ScrollPosition;
}

export interface BaseViewProps {
  filename: string;
  source: BaseDataSource;
  /** The user cannot change files in this connection. */
  readOnly?: boolean;
  /** The table starts with this state, and writes its last state here when it disappears. */
  memory?: RefObject<BaseViewMemory | null>;
  /** A note opens now, and takes the place of the table when it is ready. */
  busy?: boolean;
  /** Why the last file did not open. A new object for each occurrence. */
  openProblem?: { message: string } | null;
  onClose: () => void;
  /** Opens a note, or another file that a cell links to. */
  onOpenNote: (path: string) => void;
  onOpenAsText?: () => void;
  onUpdateCompanion?: () => void;
}

/** Selecting a header changes the sort: ascending, descending, off. */
function nextSort(sort: readonly SortKey[], columnId: string, add: boolean): readonly SortKey[] {
  const current = sort.find((key) => key.columnId === columnId);
  const next = current ? (current.descending ? null : { columnId, descending: true }) : { columnId, descending: false };
  if (!add) return next ? [next] : [];
  if (!current) return next ? [...sort, next] : sort;
  return sort.flatMap((key) => (key.columnId === columnId ? (next ?? []) : key));
}

/** True after a condition was true for some time, so that short waits stay invisible. */
function useDelayed(condition: boolean, delay: number): boolean {
  const [passed, setPassed] = useState(false);
  useEffect(() => {
    if (!condition) return setPassed(false);
    const timer = setTimeout(() => setPassed(true), delay);
    return () => clearTimeout(timer);
  }, [condition, delay]);
  return condition && passed;
}

/** The toolbar, the view bar, and the table of a base. The viewer shell and the preview page use it. */
export function BaseView({
  filename,
  source,
  readOnly = false,
  memory,
  busy = false,
  openProblem = null,
  onClose,
  onOpenNote,
  onOpenAsText,
  onUpdateCompanion,
}: BaseViewProps) {
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { currentTheme } = useSambeeTheme();
  const isPhone = useMediaQuery(theme.breakpoints.down("sm"));
  const isTouch = useMediaQuery(TOUCH_MEDIA) || isPhone;
  const tableRef = useRef<BaseTableHandle>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusTable = () => tableRef.current?.focus();

  const [initial] = useState(() => memory?.current ?? null);
  const [message, setMessage] = useState("");
  const [savedMessage, setSavedMessage] = useState("");
  const data = useBaseData({
    source,
    memory: initial?.data ?? null,
    onCellSaved: (column) => setSavedMessage(t("bases.edit.saved", { column })),
  });
  const { view, base, status, rows, unsaved, query } = data;
  const result = view?.result;
  const columns = useMemo(() => view?.settings.columns.map((column) => withColumnLabel(t, column)) ?? NO_COLUMNS, [view, t]);

  /** The text in the field. The query has no spaces at its start and its end. */
  const [searchText, setSearchText] = useState(initial?.data.query?.search ?? "");
  const [searchOpen, setSearchOpen] = useState(initial?.searchOpen ?? false);
  const [active, setActive] = useState<CellPosition>(initial?.active ?? FIRST_CELL);
  const [collapsedGroups, setCollapsedGroups] = useState(initial?.collapsedGroups ?? NO_GROUPS);
  const [menu, setMenu] = useState<TableMenuRequest | null>(null);
  const [typeMenu, setTypeMenu] = useState<TableMenuRequest | null>(null);
  const [sheetRowId, setSheetRowId] = useState<string | null>(null);
  const [showCommands, setShowCommands] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const scroll = useRef(initial?.scroll ?? START);
  const activeIdentity = useRef(initial?.activeIdentity ?? null);

  const findFiles = useCallback((rowId: string, text: string) => source.suggestFiles(rowId, text), [source]);
  const format = useMemo(() => createCellFormatter(getCurrentRegionalLocale()), []);
  const measure = useMemo(() => createTextMeasurer(`${TABLE_FONT_SIZE} ${theme.typography.fontFamily}`), [theme]);
  const { items, groupPositions } = useMemo(
    () => buildTableItems(result?.order ?? NO_ORDER, result?.groups ?? null, collapsedGroups),
    [result?.order, result?.groups, collapsedGroups]
  );
  const columnWidths = useColumnWidths({
    view,
    columns,
    rows,
    memory: initial?.widths ?? null,
    isPhone,
    surface: surfaceRef,
    format,
    measure,
  });
  const { widths } = columnWidths;
  const lines = ROW_LINES[view?.settings.rowHeight ?? "short"];
  const rowHeight =
    (isTouch ? FILE_BROWSER_ROW_HEIGHT.TOUCH_PX : FILE_BROWSER_ROW_HEIGHT.DESKTOP_PX) + (lines - 1) * BASE_TABLE.LINE_HEIGHT_PX;
  const headerHeight = isTouch ? BASE_TABLE.HEADER_HEIGHT_TOUCH_PX : BASE_TABLE.HEADER_HEIGHT_PX;

  const failedCells = useMemo(() => new Map([...unsaved].filter(([, { problem }]) => problem !== null)), [unsaved]);
  const showSaving = useDelayed(unsaved.size > failedCells.size, SAVING_INDICATOR_DELAY_MS);
  const update = status?.update ?? null;
  const showLoading = useDelayed(busy || data.loading || data.refreshing || update !== null, LOADING_INDICATOR_DELAY_MS);
  useEffect(() => {
    if (openProblem) setMessage(openProblem.message);
  }, [openProblem]);

  const hasTable = view !== null;
  useEffect(() => {
    if (hasTable) tableRef.current?.focus();
  }, [hasTable]);

  // A new order can move the current line, or remove it. Then the nearest line becomes the current one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a new order moves the current cell.
  useEffect(() => {
    setActive((current) => {
      if (current.item === HEADER_ITEM) return current;
      if (activeIdentity.current === null) return { ...current, item: firstRowItem(items) };
      const item = items.findIndex((value) => itemIdentity(value, rows, result?.groups ?? null) === activeIdentity.current);
      return { ...current, item: item >= 0 ? item : Math.max(0, Math.min(current.item, items.length - 1)) };
    });
  }, [items]);

  const takeSnapshot = useRef<() => BaseViewMemory>(null);
  takeSnapshot.current = () => ({
    data: data.remember(),
    widths: columnWidths.remember(),
    searchOpen,
    active,
    activeIdentity: activeIdentity.current,
    collapsedGroups,
    scroll: scroll.current,
  });
  useEffect(() => {
    if (!memory) return;
    return () => {
      memory.current = takeSnapshot.current?.() ?? null;
    };
  }, [memory]);

  const activeViewId = query?.viewId ?? base?.views[0]?.id ?? "";
  const activeView = base?.views.find(({ id }) => id === activeViewId);
  const changeQuery = (change: { viewId?: string; sort?: readonly SortKey[] | null; search?: string }) => {
    data.markUserWork();
    data.runQuery({ viewId: activeViewId, sort: query?.sort ?? null, search: searchText.trim(), ...change });
    tableRef.current?.scrollToTop();
  };
  const changeSearch = (text: string) => {
    setSearchText(text);
    changeQuery({ search: text.trim() });
  };
  const changeView = (viewId: string) => {
    columnWidths.reset();
    setCollapsedGroups(NO_GROUPS);
    setActive(FIRST_CELL);
    setMessage("");
    activeIdentity.current = null;
    changeQuery({ viewId, sort: null });
  };
  const shownSort = result?.sort ?? [];
  const resizeColumn = (columnId: string, width: number) => {
    data.markUserWork();
    columnWidths.resize(columnId, width);
  };
  const fitColumn = (columnId: string) => {
    data.markUserWork();
    columnWidths.fit(columnId);
  };
  const toggleGroup = (key: string) => {
    data.markUserWork();
    setCollapsedGroups((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const moveActive = (position: CellPosition) => {
    data.markUserWork();
    setMessage("");
    setActive(position);
    activeIdentity.current = itemIdentity(items[position.item], rows, result?.groups ?? null);
  };

  const editCell = (row: BaseRow, index: number, value: CellValue) => {
    data.markUserWork();
    // The same text again is not announced, for example for two edits in the same column.
    setSavedMessage("");
    data.editCell(row.id, index, value);
  };
  const refuseEdit = (refusal: EditRefusal, column: BaseColumn, row: BaseRow) => setMessage(describeRefusal(t, refusal, column, row));
  const undoEdit = () => {
    const undone = data.undoEdit();
    if (!undone) return;
    data.markUserWork();
    setSavedMessage("");
    if (undone.status === "hidden-column") {
      setMessage(t("bases.edit.undoHidden", { column: undone.columnLabel }));
      return;
    }
    const item = items.findIndex((value) => !isGroupItem(value) && rows[value]?.id === undone.rowId);
    // The filters, the search, or a collapsed group can hide the note.
    if (item < 0) setMessage(t("bases.edit.undone", { column: undone.columnLabel, name: noteName(undone.rowId) }));
    else tableRef.current?.showCell({ item, column: columns.findIndex(({ id }) => id === undone.columnId) });
  };

  const openSearch = () => {
    setSearchOpen(true);
    // The field is not in the page before the next render.
    requestAnimationFrame(() => searchRef.current?.select());
  };
  const closeSearch = () => {
    setSearchOpen(false);
    if (searchText) changeSearch("");
    focusTable();
  };
  const isChanged = (query?.sort ?? null) !== null || columnWidths.isChanged || collapsedGroups.size > 0;
  const resetView = () => {
    columnWidths.reset();
    setCollapsedGroups(NO_GROUPS);
    changeQuery({ sort: null });
    focusTable();
  };

  const shortcuts: KeyboardShortcut[] = [
    { ...COMMON_SHORTCUTS.SEARCH, handler: openSearch },
    { ...BROWSER_SHORTCUTS.REFRESH, allowInInput: true, handler: data.refresh },
    { ...VIEWER_SHORTCUTS.COMMAND_PALETTE, allowInInput: true, handler: () => setShowCommands(true) },
    { ...BROWSER_SHORTCUTS.SHOW_HELP, handler: () => setShowHelp(true) },
    { ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE, allowInInput: true, handler: () => setShowHelp(true) },
    { ...COMMON_SHORTCUTS.CLOSE, handler: () => (searchOpen ? closeSearch() : onClose()) },
  ];
  useKeyboardShortcuts({ shortcuts, active: sheetRowId === null });

  const groupKeys = result?.groups?.map((group) => groupKey(group.value)) ?? [];
  const refreshAction: ViewerToolbarAction = { id: "refresh", label: t("bases.refresh"), icon: <Refresh />, onClick: data.refresh };
  const menuActions: ViewerToolbarAction[] = [
    ...(groupKeys.length > 0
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
      : []),
    { id: "rebuild", label: t("bases.actions.rebuild"), icon: <RestartAlt />, onClick: data.rebuild },
    ...(onOpenAsText ? [{ id: "open-as-text", label: t("bases.actions.openAsText"), icon: <Article />, onClick: onOpenAsText }] : []),
  ];
  const helpLabel = t("fileBrowser.chrome.helpMenu.keyboardShortcuts");
  const helpAction: ViewerToolbarAction = {
    id: "help",
    label: helpLabel,
    title: withShortcut({ ...BROWSER_SHORTCUTS.SHOW_HELP, description: helpLabel }),
    icon: <Keyboard />,
    onClick: () => setShowHelp(true),
    opens: "dialog",
  };
  const commands: ViewerCommand[] = [
    ...menuActions.map(({ id, label, onClick }) => ({ id, title: label, run: onClick })),
    ...(isChanged ? [{ id: "reset-view", title: t("bases.resetView"), run: resetView }] : []),
  ];

  const { toolbarBg, toolbarText } = getViewerColors(currentTheme, "markdown");
  const resultCount = result?.order.length ?? 0;
  const progressText = status && update && !status.complete ? describeProgress(update) : "";
  const resultText =
    base && result
      ? t("bases.results", { count: resultCount, countText: formatLocalizedNumber(resultCount), scope: scopeName(t, base.scope) })
      : "";
  const statusText = (showLoading && progressText) || resultText || (showLoading ? t("bases.opening") : "");
  const failedEdits = [...failedCells.values()];
  const updateNotice = view ? describeUpdate() : null;
  const isEmpty = view !== null && resultCount === 0 && !data.loading && (status?.complete || !update);
  const sheetRow = rows.find(({ id }) => id === sheetRowId) ?? null;
  const cellOf = (request: TableMenuRequest | null) => ({
    column: columns[request?.position.column ?? -1],
    row: rows[items[request?.position.item ?? -1] ?? -1],
  });

  function describeProgress({ phase, read, total }: NonNullable<BaseStatus["update"]>): string {
    if (phase !== "reading") return t(`bases.${phase}`);
    return t("bases.reading", { read: formatLocalizedNumber(read), total: formatLocalizedNumber(total) });
  }
  /** Why the shown results are old or not complete. */
  function describeUpdate(): { message: string; action: string } | null {
    const retry = t("common.actions.retry");
    if (data.problem) return { message: describeProblem(t, data.problem), action: retry };
    if (!status?.problem || update || isLimitProblem(status.problem)) return null;
    const action = status.problem === "time-limit" ? t("bases.actions.continueReading") : retry;
    return { message: describeUpdateProblem(t, status), action };
  }
  function describeEmpty(): string {
    if (query?.search) return t("bases.states.noMatches", { search: query.search });
    if (status?.notes.total === 0) return t("bases.states.noNotes", { scope: scopeName(t, base?.scope ?? "") });
    return t("bases.states.filtered");
  }
  /** After an action in the bar, its button is gone. */
  const inBar = (action: () => void) => () => {
    action();
    focusTable();
  };

  return (
    <Box
      ref={surfaceRef}
      dir={i18n.dir()}
      sx={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, bgcolor: "background.default", color: "text.primary" }}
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
        desktopActions={{ menu: [...menuActions, helpAction] }}
        phoneActions={[
          { id: "search", label: t("common.search.action"), icon: <Search />, onClick: openSearch, opens: "find" },
          refreshAction,
          ...menuActions,
        ]}
      />

      <Box
        sx={(current) => ({
          ...getSecondaryActionStripStyle(current),
          display: "flex",
          alignItems: "center",
          flexWrap: isPhone ? "wrap" : "nowrap",
          gap: 1,
          minHeight: isTouch ? 48 : 40,
          boxSizing: "border-box",
          flexShrink: 0,
        })}
      >
        {base && activeView && (
          <BaseViewMenu views={base.views} activeId={activeViewId} isTouch={isTouch} onChange={changeView} onClosed={focusTable} />
        )}
        {message ? null : failedEdits.length > 0 ? (
          <BaseSaveNotice
            failed={failedEdits}
            format={format}
            isPhone={isPhone}
            isTouch={isTouch}
            onRetry={(cells, replace) => inBar(() => data.retry(cells, replace))()}
            onDiscard={(cell) => inBar(() => data.discard(cell))()}
            onOpenNote={onOpenNote}
          />
        ) : updateNotice ? (
          <BaseBarNotice
            role="alert"
            message={updateNotice.message}
            actions={[{ id: "refresh", label: updateNotice.action, onClick: inBar(data.refresh) }]}
            isPhone={isPhone}
            isTouch={isTouch}
          />
        ) : null}
        {data.waiting && (
          <BaseBarNotice
            role="status"
            message={t("bases.newResults")}
            actions={[{ id: "update", label: t("bases.update"), onClick: inBar(data.showWaiting) }]}
            isPhone={isPhone}
            isTouch={isTouch}
          />
        )}
        <Typography
          role="status"
          variant="body2"
          noWrap={!isPhone}
          title={message}
          sx={{
            flex: 1,
            minWidth: 0,
            ...(isPhone && (message ? { order: 1, flex: "1 0 100%", pb: 0.5 } : showSaving ? {} : visuallyHidden)),
          }}
        >
          {message || (showSaving ? t("bases.edit.saving") : "")}
        </Typography>
        {searchOpen && (
          <BaseSearchField
            inputRef={searchRef}
            value={searchText}
            isPhone={isPhone}
            isTouch={isTouch}
            onChange={changeSearch}
            onClose={closeSearch}
            onLeave={focusTable}
          />
        )}
        {isChanged && view && (
          <Button size="small" color="inherit" onClick={resetView} sx={{ flexShrink: 0, minHeight: isTouch ? 44 : 28 }}>
            {t("bases.resetView")}
          </Button>
        )}
        {showLoading && !progressText && (
          <CircularProgress
            size={16}
            aria-label={t("bases.updating")}
            sx={{ flexShrink: 0, "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } } }}
          />
        )}
        {view && status && <BaseNotices status={status} otherLayout={view.settings.otherLayout} isPhone={isPhone} isTouch={isTouch} />}
        <Typography variant="body2" noWrap title={statusText} sx={{ flexShrink: 1, minWidth: 0, fontVariantNumeric: "tabular-nums" }}>
          {statusText}
        </Typography>
        {/* The table shows the new value, so a visible message for each save is not necessary. */}
        <Box role="status" sx={visuallyHidden}>
          {savedMessage}
        </Box>
        {/* Progress steps are too many to announce. */}
        <Box role="status" sx={visuallyHidden}>
          {!data.loading && !update && resultText}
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
            widths={widths}
            rowHeight={rowHeight}
            headerHeight={headerHeight}
            lines={lines}
            search={query?.search.toLowerCase() ?? ""}
            format={format}
            measure={measure}
            failedCells={failedCells}
            active={active}
            opensRowOnTap={isPhone}
            readOnly={readOnly}
            tags={status?.tags ?? []}
            findFiles={findFiles}
            initialScroll={initial?.scroll ?? START}
            onScroll={(position) => {
              scroll.current = position;
            }}
            onActiveChange={moveActive}
            onSort={(columnId, add) => changeQuery({ sort: nextSort(shownSort, columnId, add) })}
            onToggleGroup={toggleGroup}
            onOpenRow={(row) => onOpenNote(row.id)}
            onShowRow={(row) => setSheetRowId(row.id)}
            onFollowLink={onOpenNote}
            onEdit={editCell}
            onEditRefused={refuseEdit}
            onChooseType={setTypeMenu}
            onUndo={undoEdit}
            onResize={resizeColumn}
            onFitColumn={fitColumn}
            onMenu={setMenu}
          />
        )}
        {!view && data.problem && (
          <BaseProblemPanel
            problem={data.problem}
            onRetry={data.refresh}
            onOpenAsText={onOpenAsText}
            onUpdateCompanion={onUpdateCompanion}
          />
        )}
        {!view && !data.problem && update?.phase === "waiting" && showLoading && (
          <CenteredMessage
            role="status"
            message={t("bases.waiting")}
            actions={[{ id: "cancel", label: t("common.actions.cancel"), onClick: onClose }]}
          />
        )}
        {isEmpty && (
          <Box sx={{ position: "absolute", inset: `${headerHeight}px 0 auto` }}>
            <CenteredMessage
              role="status"
              message={describeEmpty()}
              actions={query?.search ? [{ id: "clear", label: t("common.search.clear"), onClick: closeSearch }] : []}
            />
          </Box>
        )}
      </Box>

      <BaseTableMenu
        request={menu}
        {...cellOf(menu)}
        sort={shownSort}
        width={widths[menu?.position.column ?? -1] ?? 0}
        readOnly={readOnly}
        onClose={() => setMenu(null)}
        onSort={(sort) => changeQuery({ sort })}
        onFit={fitColumn}
        onResize={resizeColumn}
        onOpenRow={(row) => onOpenNote(row.id)}
        onCopy={(row, index) => void navigator.clipboard?.writeText(cellText(t, format, row.cells[index] ?? null))}
        onEdit={(position) => tableRef.current?.startEditing(position)}
      />
      <CellTypeMenu
        anchor={typeMenu?.anchor}
        column={cellOf(typeMenu).column?.label ?? ""}
        onClose={() => setTypeMenu(null)}
        onChoose={(type) => typeMenu && tableRef.current?.startEditing(typeMenu.position, type)}
      />
      <BaseRowSheet
        row={sheetRow}
        rows={rows}
        columns={columns}
        failedCells={failedCells}
        readOnly={readOnly}
        tags={status?.tags ?? []}
        findFiles={findFiles}
        format={format}
        onClose={() => setSheetRowId(null)}
        onOpenRow={(row) => {
          setSheetRowId(null);
          onOpenNote(row.id);
        }}
        onFollowLink={(path) => {
          setSheetRowId(null);
          onOpenNote(path);
        }}
        onEdit={editCell}
      />
      <ViewerCommandPalette open={showCommands} onClose={() => setShowCommands(false)} shortcuts={shortcuts} commands={commands} />
      <KeyboardShortcutsHelp
        open={showHelp}
        onClose={() => setShowHelp(false)}
        shortcuts={[...shortcuts, ...HELP_SHORTCUTS]}
        title={t("keyboardShortcutsHelp.titles.baseViewer")}
        container={viewerFullscreenContainer}
      />
    </Box>
  );
}

/** The table handles these keys itself. */
const HELP_SHORTCUTS: readonly KeyboardShortcut[] = Object.values(BASE_TABLE_SHORTCUTS).map((shortcut) => ({
  ...shortcut,
  handler: () => {},
}));
