import { Article, Edit, Keyboard, Logout, Refresh, RestartAlt, Search, Undo, UnfoldLess, UnfoldMore } from "@mui/icons-material";
import { Box, CircularProgress, IconButton, Typography, useMediaQuery, useTheme } from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import { type ReactNode, type RefObject, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyboardShortcutsHelp } from "../../components/KeyboardShortcutsHelp";
import { ViewerCommandPalette } from "../../components/Viewer/ViewerCommandPalette";
import { ViewerControls, ViewerFilenameBadge, type ViewerToolbarAction } from "../../components/Viewer/ViewerControls";
import { UnsavedChangesDot } from "../../components/Viewer/ViewerEditDialogs";
import { ViewerProgress } from "../../components/Viewer/ViewerNotifications";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { createSaveToolbarAction } from "../../components/Viewer/viewerToolbarActions";
import { BASE_TABLE_SHORTCUTS, BROWSER_SHORTCUTS, COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import type { ViewerCommand } from "../../config/viewerCommands";
import { type KeyboardShortcut, type ShortcutHelpGroup, useKeyboardShortcuts, withShortcut } from "../../hooks/useKeyboardShortcuts";
import { getCurrentRegionalLocale } from "../../i18n";
import { useSambeeTheme } from "../../theme";
import { getSecondaryActionStripStyle } from "../../theme/commonStyles";
import { FILE_BROWSER_ROW_HEIGHT } from "../../theme/constants";
import { getViewerColors } from "../../theme/viewerStyles";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import { NAME_COLUMN_ID, viewColumnIds, viewIds } from "../baseProperties";
import type { ViewEdit } from "../editBase";
import type { BaseColumn, BaseDataSource, BaseQuery, BaseRow, BaseStatus, SortKey } from "../protocol";
import { type CellValue, createCellFormatter } from "../values";
import {
  BaseBarButton,
  BaseColumnMenu,
  BaseSearchField,
  BaseViewMenu,
  barControlHeight,
  type ColumnChoices,
  type ViewMenuAction,
} from "./BaseBarControls";
import { BaseBarNotice, BaseSaveNotice } from "./BaseBarNotice";
import { BaseEditControls, type EditPanel } from "./BaseEditControls";
import { BaseEditDialogs, type EditQuestion } from "./BaseEditDialogs";
import { BaseNotices } from "./BaseNotices";
import { BaseProblemPanel, CenteredMessage } from "./BaseProblemPanel";
import { BaseRowSheet } from "./BaseRowSheet";
import { BaseTable, type BaseTableHandle, type CellPosition, type ScrollPosition, type TableMenuRequest } from "./BaseTable";
import { BaseTableMenu, CellTypeMenu, type HeaderEdits, SummaryMenu } from "./BaseTableMenu";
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
import { clampColumnWidth } from "./columnWidths";
import { BASE_TABLE, LOADING_INDICATOR_DELAY_MS, ROW_LINES, SAVING_INDICATOR_DELAY_MS } from "./tableConstants";
import {
  buildTableItems,
  createTextMeasurer,
  type EditRefusal,
  firstRowItem,
  HEADER_ITEM,
  isGroupItem,
  itemIdentity,
  type TableReadOnlyReason,
  withVisibleCells,
} from "./tableModel";
import { type BaseDataMemory, useBaseData } from "./useBaseData";
import type { BaseEditing } from "./useBaseEditing";
import { type ColumnWidthMemory, useColumnWidths } from "./useColumnWidths";
import { useViewEdits } from "./useViewEdits";
import { summaryChoices, summaryLabel, summaryOf } from "./viewOptions";

const TOUCH_MEDIA = "(pointer: coarse)";
const FIRST_CELL: CellPosition = { item: 0, column: 0 };
const START: ScrollPosition = { left: 0, top: 0 };
const NO_GROUPS: ReadonlySet<string> = new Set();
const NO_COLUMNS: readonly BaseColumn[] = [];
const NO_HIDDEN_COLUMNS: ReadonlySet<string> = new Set();
const NO_ORDER = new Uint32Array();
const CELL_FONT = "14px";
const HEADING_FONT = "600 13px";
const SUMMARY_LABEL_FONT = `${BASE_TABLE.SUMMARY_LABEL_FONT_PX}px`;
/** On phones, long texts become shorter. Otherwise, they would push the other items of the bar to a second line. */
const COMPACT_TEXT_SX = { flex: "1 1 0", maxWidth: "max-content" };
const COMPACT_VIEW_NAME_SX = { ...COMPACT_TEXT_SX, minWidth: 96 };

/** Everything that the user sees in the table. With it, the table looks the same when the user returns from a note. */
export interface BaseViewMemory {
  data: BaseDataMemory;
  widths: ColumnWidthMemory;
  searchOpen: boolean;
  active: CellPosition;
  activeIdentity: string | null;
  collapsedGroups: ReadonlySet<string>;
  hiddenColumns: ReadonlySet<string>;
  scroll: ScrollPosition;
}

export interface BaseViewProps {
  /** The name of the base in the toolbar. */
  title: string;
  source: BaseDataSource;
  /** The user cannot change files in this connection. */
  readOnly?: boolean;
  /** Without this, there is no **Edit view**. */
  editing?: BaseEditing;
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

/** Removes an item, or adds it if it is missing. */
function toggled(items: ReadonlySet<string>, item: string): ReadonlySet<string> {
  const next = new Set(items);
  if (!next.delete(item)) next.add(item);
  return next;
}

/** The columns and rows without the hidden columns. A row without changes stays the same object, so that it does not render again. */
function useVisibleColumns(columns: readonly BaseColumn[], rows: readonly BaseRow[], hidden: ReadonlySet<string>) {
  const visible = useMemo(() => {
    const indexes = columns.flatMap(({ id }, index) => (hidden.has(id) ? [] : [index]));
    return { indexes, columns: columns.filter(({ id }) => !hidden.has(id)), rows: new WeakMap<BaseRow, BaseRow>() };
  }, [columns, hidden]);
  const visibleRows = useMemo(() => {
    if (visible.indexes.length === columns.length) return rows;
    return rows.map((row) => {
      const known = visible.rows.get(row) ?? withVisibleCells(row, visible.indexes);
      visible.rows.set(row, known);
      return known;
    });
  }, [visible, columns, rows]);
  return { columns: visible.columns, rows: visibleRows };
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
  title,
  source,
  readOnly = false,
  editing,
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
  /** Only for screen readers. */
  const [announcement, setAnnouncement] = useState("");
  /** In **Edit view**, a column can get another position while its menu is open. */
  const [menu, setMenu] = useState<(TableMenuRequest & { columnId: string | undefined }) | null>(null);
  const [typeMenu, setTypeMenu] = useState<TableMenuRequest | null>(null);
  const [sheetRowId, setSheetRowId] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const isEditView = Boolean(editing?.base);
  // In **Edit view**, the table shows each change immediately, also while the menu of the column is open.
  const menuHoldsRows = menu !== null && !(isEditView && menu.position.item === HEADER_ITEM);
  const data = useBaseData({
    source,
    memory: initial?.data ?? null,
    holdRows: busy || isEditing || menuHoldsRows || typeMenu !== null || sheetRowId !== null,
    onCellSaved: (column) => setAnnouncement(t("bases.edit.saved", { column })),
  });
  const { view, base, status, unsaved, query } = data;
  const result = view?.result;
  const [hiddenColumns, setHiddenColumns] = useState(initial?.hiddenColumns ?? NO_HIDDEN_COLUMNS);
  const allColumns = useMemo(() => view?.settings.columns.map((column) => withColumnLabel(t, column)) ?? NO_COLUMNS, [view, t]);
  const { columns, rows } = useVisibleColumns(allColumns, data.rows, hiddenColumns);
  const activeViewId = query?.viewId ?? base?.views[0]?.id ?? "";
  const viewEdits = useViewEdits({ editing, viewId: activeViewId, shown: allColumns, notesVersion: status?.updatedAt ?? null });
  const views = viewEdits?.views ?? base?.views ?? [];
  const activeView = views.find(({ id }) => id === activeViewId);

  /** The text in the field. The query has no spaces at its start and its end. */
  const [searchText, setSearchText] = useState(initial?.data.query?.search ?? "");
  const [searchOpen, setSearchOpen] = useState(initial?.searchOpen ?? false);
  const [active, setActive] = useState<CellPosition>(initial?.active ?? FIRST_CELL);
  const [collapsedGroups, setCollapsedGroups] = useState(initial?.collapsedGroups ?? NO_GROUPS);
  const [columnMenuOpen, setColumnMenuOpen] = useState(false);
  const [editPanel, setEditPanel] = useState<EditPanel | null>(null);
  /** These columns come first in the list of all properties. The order must not change while the list is open. */
  const [listedColumns, setListedColumns] = useState<readonly string[]>([]);
  const [summaryMenu, setSummaryMenu] = useState<{ columnId: string; anchor: TableMenuRequest["anchor"] } | null>(null);
  const [question, setQuestion] = useState<EditQuestion | null>(null);
  const [showCommands, setShowCommands] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const scroll = useRef(initial?.scroll ?? START);
  const activeIdentity = useRef(initial?.activeIdentity ?? null);
  /**
   * The cell with the name or the link that the user selected to open a file. The current cell does not move there,
   * because this would be visible only for a moment. But it is the current cell after the return from the file.
   */
  const openedFrom = useRef<{ position: CellPosition; identity: string | null } | null>(null);

  const findFiles = useCallback((rowId: string, text: string) => source.suggestFiles(rowId, text), [source]);
  const format = useMemo(() => createCellFormatter(getCurrentRegionalLocale()), []);
  const measure = useMemo(() => {
    const { fontFamily } = theme.typography;
    const measureIn = (font: string) => createTextMeasurer(`${font} ${fontFamily}`);
    return { cell: measureIn(CELL_FONT), heading: measureIn(HEADING_FONT), summaryLabel: measureIn(SUMMARY_LABEL_FONT) };
  }, [theme]);
  const { items, groupPositions } = useMemo(
    () => buildTableItems(result?.order ?? NO_ORDER, result?.groups ?? null, collapsedGroups),
    [result?.order, result?.groups, collapsedGroups]
  );
  const columnWidths = useColumnWidths({
    view,
    columns: allColumns,
    hiddenColumns,
    rows: data.rows,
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: A file that cannot open has a new problem, or it ends the wait.
  useEffect(() => {
    if (busy || !openedFrom.current) return;
    // The table stays visible, so the user must see which file did not open.
    setActive(openedFrom.current.position);
    activeIdentity.current = openedFrom.current.identity;
    openedFrom.current = null;
  }, [busy, openProblem]);

  const hasTable = view !== null;
  useEffect(() => {
    if (hasTable) tableRef.current?.focus();
  }, [hasTable]);

  // A new order can move the current line, or remove it. Then the nearest line becomes the current one. After a change of
  // the base, the same is true for the columns.
  const previousColumns = useRef(columns);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Only a new order moves the current cell.
  useEffect(() => {
    const before = previousColumns.current;
    setActive((position) => {
      const lastColumn = columns.length > 0 ? columns.length - 1 : position.column;
      const column = columns.findIndex(({ id }) => id === before[position.column]?.id);
      const current = { ...position, column: column >= 0 ? column : Math.min(position.column, lastColumn) };
      if (current.item === HEADER_ITEM) return current;
      if (activeIdentity.current === null) return { ...current, item: firstRowItem(items) };
      const item = items.findIndex((value) => itemIdentity(value, rows, result?.groups ?? null) === activeIdentity.current);
      return { ...current, item: item >= 0 ? item : Math.max(0, Math.min(current.item, items.length - 1)) };
    });
  }, [items]);
  useEffect(() => {
    previousColumns.current = columns;
  }, [columns]);

  const takeSnapshot = useRef<() => BaseViewMemory>(null);
  takeSnapshot.current = () => ({
    data: data.remember(),
    widths: columnWidths.remember(),
    searchOpen,
    active: openedFrom.current?.position ?? active,
    activeIdentity: openedFrom.current ? openedFrom.current.identity : activeIdentity.current,
    collapsedGroups,
    hiddenColumns,
    scroll: scroll.current,
  });
  useEffect(() => {
    if (!memory) return;
    return () => {
      memory.current = takeSnapshot.current?.() ?? null;
    };
  }, [memory]);

  const changeQuery = (change: Partial<BaseQuery>) => {
    data.markUserWork();
    const current = { viewId: activeViewId, sort: query?.sort ?? null, search: searchText.trim(), hiddenColumns: [...hiddenColumns] };
    data.runQuery({ ...current, ...change });
    tableRef.current?.scrollToTop();
  };
  const changeSearch = (text: string) => {
    setSearchText(text);
    changeQuery({ search: text.trim() });
  };
  const changeView = (viewId: string) => {
    columnWidths.reset();
    setCollapsedGroups(NO_GROUPS);
    setHiddenColumns(NO_HIDDEN_COLUMNS);
    setActive(FIRST_CELL);
    setMessage("");
    activeIdentity.current = null;
    changeQuery({ viewId, sort: null, hiddenColumns: [] });
  };
  const hideColumns = (hidden: ReadonlySet<string>) => {
    data.markUserWork();
    const currentId = columns[active.column]?.id;
    const remaining = allColumns.filter(({ id }) => !hidden.has(id));
    const position = remaining.findIndex(({ id }) => id === currentId);
    // If the current column is hidden now, its neighbor takes its place.
    setActive({ ...active, column: position >= 0 ? position : Math.max(0, Math.min(active.column, remaining.length - 1)) });
    setHiddenColumns(hidden);
  };
  const showColumns = (hidden: ReadonlySet<string>) => {
    hideColumns(hidden);
    // Without a search, the rows stay the same.
    if (searchText.trim()) changeQuery({ hiddenColumns: [...hidden] });
  };
  // In **Edit view**, the same controls change the base.
  const shownSort = viewEdits?.sort ?? result?.sort ?? [];
  const changeSort = (sort: readonly SortKey[]) => {
    if (!viewEdits) changeQuery({ sort });
    else if (viewEdits.change({ type: "sort", sort })) tableRef.current?.scrollToTop();
  };
  const changeGroup = (group: SortKey | null) => {
    if (!viewEdits?.change({ type: "group", group })) return;
    setCollapsedGroups(NO_GROUPS);
    tableRef.current?.scrollToTop();
  };
  const hideColumn = (columnId: string) => {
    if (viewEdits) viewEdits.change({ type: "hide-column", columnId });
    else showColumns(new Set([...hiddenColumns, columnId]));
  };
  const resizeColumn = (columnId: string, width: number) => {
    if (viewEdits?.isLocked) return;
    data.markUserWork();
    columnWidths.resize(columnId, width);
  };
  const saveWidth = (columnId: string, width: number) => {
    viewEdits?.change({ type: "resize-column", columnId, width });
  };
  const setColumnWidth = (columnId: string, width: number | null) => {
    if (width === null) return;
    resizeColumn(columnId, width);
    saveWidth(columnId, clampColumnWidth(width));
  };
  const fitColumn = (columnId: string) => setColumnWidth(columnId, columnWidths.fittedWidth(columnId));
  /** The user can see the new position, but a screen reader does not know it. */
  const announcePosition = (name: string, position: number, count: number) =>
    setAnnouncement(t("bases.editView.position", { name, position, count }));
  const moveColumn = (columnId: string, before: string | null) => {
    if (!viewEdits) return;
    const changed = viewEdits.change({ type: "move-column", columnId, before })?.views?.[viewEdits.index];
    if (!changed) return;
    const ids = viewColumnIds(changed);
    const name = viewEdits.columns.find(({ id }) => id === columnId)?.label ?? "";
    announcePosition(name, ids.indexOf(columnId) + 1, ids.length);
  };
  /** Changes the list of views, and then shows the view at the position `index`. */
  const changeViews = (edit: ViewEdit, index: number, isSameView: boolean) => {
    const changed = viewEdits?.change(edit)?.views ?? [];
    const viewId = viewIds(changed)[index];
    if (viewId === undefined) return;
    // The ID of a view contains its name.
    if (!isSameView) changeView(viewId);
    else data.runQuery({ viewId, sort: null, search: searchText.trim(), hiddenColumns: [] });
  };
  const moveView = (step: number) => {
    if (!viewEdits) return;
    const to = viewEdits.index + step;
    changeViews({ type: "move-view", to }, to, true);
    announcePosition(viewEdits.view.name, to + 1, viewEdits.views.length);
  };
  const answerQuestion = (asked: EditQuestion, name: string) => {
    if (!viewEdits || !editing) return;
    const { index } = viewEdits;
    switch (asked.type) {
      case "rename-column":
        editing.change({ type: asked.type, columnId: asked.columnId, name });
        return;
      case "add-view": {
        const added = viewIds(editing.change({ type: asked.type, name })?.views ?? []).at(-1);
        if (added !== undefined) changeView(added);
        return;
      }
      case "rename-view":
        return changeViews({ type: asked.type, name }, index, true);
      case "duplicate-view":
        return changeViews({ type: asked.type, name }, index + 1, false);
      case "delete-view":
        return changeViews({ type: asked.type }, Math.min(index, viewEdits.views.length - 2), false);
    }
  };
  const toggleGroup = (id: string) => {
    data.markUserWork();
    setCollapsedGroups((current) => toggled(current, id));
  };
  const identityAt = ({ item }: CellPosition) => itemIdentity(items[item], rows, result?.groups ?? null);
  const moveActive = (position: CellPosition) => {
    data.markUserWork();
    setMessage("");
    setActive(position);
    activeIdentity.current = identityAt(position);
    openedFrom.current = null;
  };
  const openFileFrom = (path: string, position: CellPosition) => {
    setMessage("");
    openedFrom.current = { position, identity: identityAt(position) };
    onOpenNote(path);
  };

  const editCell = (row: BaseRow, column: BaseColumn | undefined, value: CellValue, previous: CellValue) => {
    if (!column) return;
    data.markUserWork();
    // The same text again is not announced, for example for two edits in the same column.
    setAnnouncement("");
    data.editCell(row.id, column.id, value, previous);
  };
  const refuseEdit = (refusal: EditRefusal, column: BaseColumn, row: BaseRow) => setMessage(describeRefusal(t, refusal, column, row));
  const undoEdit = () => {
    const undone = data.undoEdit();
    if (!undone) return;
    data.markUserWork();
    setAnnouncement("");
    if (undone.status === "hidden-column") {
      setMessage(t("bases.edit.undoHidden", { column: undone.columnLabel }));
      return;
    }
    const item = items.findIndex((value) => !isGroupItem(value) && rows[value]?.id === undone.rowId);
    const column = columns.findIndex(({ id }) => id === undone.columnId);
    // The filters, the search, or a collapsed group can hide the note. The user can also hide the column.
    if (item < 0 || column < 0) setMessage(t("bases.edit.undone", { column: undone.columnLabel, name: noteName(undone.rowId) }));
    else tableRef.current?.showCell({ item, column });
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
  /** In **Edit view**, the changes are in the base. */
  const isChanged =
    !isEditView && ((query?.sort ?? null) !== null || columnWidths.isChanged || collapsedGroups.size > 0 || hiddenColumns.size > 0);
  const resetView = () => {
    columnWidths.reset();
    setCollapsedGroups(NO_GROUPS);
    hideColumns(NO_HIDDEN_COLUMNS);
    changeQuery({ sort: null, hiddenColumns: [] });
    focusTable();
  };
  const startEditView = useEffectEvent(() => {
    // The user must see the settings of the base, and not temporary changes of them.
    columnWidths.reset();
    hideColumns(NO_HIDDEN_COLUMNS);
    if (base) data.runQuery({ viewId: activeViewId, sort: null, search: searchText.trim(), hiddenColumns: [] });
    setMessage("");
    focusTable();
  });
  const endEditView = useEffectEvent(() => {
    columnWidths.reset();
    setEditPanel(null);
    setColumnMenuOpen(false);
    setSummaryMenu(null);
    setQuestion(null);
    setMessage("");
    focusTable();
  });
  useEffect(() => {
    if (!isEditView) return;
    startEditView();
    return () => endEditView();
  }, [isEditView]);

  const refreshShortcut: KeyboardShortcut = {
    ...BROWSER_SHORTCUTS.REFRESH,
    description: t("bases.actions.refresh"),
    allowInInput: true,
    // The same key gets a missing edit lock again.
    enabled: !editing?.canRetry,
    handler: data.refresh,
  };
  const editShortcut: KeyboardShortcut = {
    ...COMMON_SHORTCUTS.EDIT,
    description: t("bases.editView.start"),
    enabled: editing?.canStart ?? false,
    handler: () => editing?.start(),
  };
  const retryShortcut: KeyboardShortcut = {
    ...COMMON_SHORTCUTS.RETRY_EDITING,
    enabled: editing?.canRetry ?? false,
    handler: () => editing?.start(),
  };
  const leaveShortcut: KeyboardShortcut = {
    ...COMMON_SHORTCUTS.CLOSE,
    description: t("bases.editView.leave"),
    handler: () => (searchOpen ? closeSearch() : editing?.leave()),
  };
  const shortcuts: KeyboardShortcut[] = [
    { ...COMMON_SHORTCUTS.SEARCH, handler: openSearch },
    refreshShortcut,
    ...(editing && !isEditView ? [editShortcut] : []),
    ...(editing && isEditView ? [{ ...COMMON_SHORTCUTS.SAVE, allowInInput: true, handler: editing.save }, retryShortcut] : []),
    { ...VIEWER_SHORTCUTS.COMMAND_PALETTE, allowInInput: true, handler: () => setShowCommands(true) },
    { ...BROWSER_SHORTCUTS.SHOW_HELP, handler: () => setShowHelp(true) },
    { ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE, allowInInput: true, handler: () => setShowHelp(true) },
    isEditView ? leaveShortcut : { ...COMMON_SHORTCUTS.CLOSE, handler: () => (searchOpen ? closeSearch() : onClose()) },
  ];
  useKeyboardShortcuts({ shortcuts, active: sheetRowId === null });

  const groupIds = result?.groups?.map(({ id }) => id) ?? [];
  const toAction = (shortcut: KeyboardShortcut, icon: ReactNode): ViewerToolbarAction => ({
    id: shortcut.id,
    kind: "icon",
    label: shortcut.description,
    title: withShortcut(shortcut),
    icon,
    disabled: shortcut.enabled === false,
    onClick: () => shortcut.handler(),
  });
  // As in the Markdown viewer, **Save** takes the place of the button that starts the edit.
  const editAction = editing && !isEditView ? toAction(editShortcut, <Edit />) : null;
  const saveAction =
    editing && isEditView
      ? createSaveToolbarAction({
          onClick: editing.save,
          isMobile: isPhone,
          disabled: !editing.canChange || !editing.isDirty,
          busy: editing.isSaving,
        })
      : null;
  const menuActions: ViewerToolbarAction[] = [
    ...(editing?.canRetry ? [toAction(retryShortcut, <Refresh />)] : []),
    ...(isEditView ? [toAction(leaveShortcut, <Logout />)] : []),
    ...(groupIds.length > 0
      ? [
          {
            id: "collapse-groups",
            label: t("bases.actions.collapseGroups"),
            icon: <UnfoldLess />,
            onClick: () => setCollapsedGroups(new Set(groupIds)),
          },
          {
            id: "expand-groups",
            label: t("bases.actions.expandGroups"),
            icon: <UnfoldMore />,
            onClick: () => setCollapsedGroups(NO_GROUPS),
          },
        ]
      : []),
    {
      id: "rebuild",
      label: t("bases.actions.rebuild"),
      title: t("bases.actions.rebuildHint"),
      icon: <RestartAlt />,
      onClick: data.rebuild,
    },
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
  /** After an action in the bar, its button is gone. */
  const inBar = (action: () => void) => () => {
    action();
    focusTable();
  };
  /** If the table looks for changes by itself, the user does not need a button for this. */
  const showRefresh = hasTable && status?.checkPause === null;
  const openColumnMenu = (isOpen: boolean) => {
    if (isOpen && viewEdits) setListedColumns(viewEdits.columns.map(({ id }) => id));
    setColumnMenuOpen(isOpen);
  };
  const openEditPanel = (panel: EditPanel | null) => {
    if (panel && viewEdits) setListedColumns(viewEdits.columns.map(({ id }) => id));
    setEditPanel(panel);
  };
  const isLocked = viewEdits?.isLocked ?? false;
  const viewActions: ViewMenuAction[] = viewEdits
    ? [
        { id: "add", label: t("bases.editView.views.add"), disabled: isLocked, onClick: () => setQuestion({ type: "add-view" }) },
        { id: "rename", label: t("bases.editView.views.rename"), disabled: isLocked, onClick: () => setQuestion({ type: "rename-view" }) },
        {
          id: "duplicate",
          label: t("bases.editView.views.duplicate"),
          disabled: isLocked,
          onClick: () => setQuestion({ type: "duplicate-view" }),
        },
        {
          id: "up",
          label: t("bases.editView.views.moveUp"),
          disabled: isLocked || viewEdits.index === 0,
          keepOpen: true,
          onClick: () => moveView(-1),
        },
        {
          id: "down",
          label: t("bases.editView.views.moveDown"),
          disabled: isLocked || viewEdits.index === views.length - 1,
          keepOpen: true,
          onClick: () => moveView(1),
        },
        {
          id: "delete",
          label: t("bases.editView.views.delete"),
          // A base always has a view.
          disabled: isLocked || views.length === 1,
          onClick: () => setQuestion({ type: "delete-view" }),
        },
      ]
    : [];
  const editCommands: ViewerCommand[] = viewEdits
    ? [
        ...viewActions
          .filter(({ disabled }) => !disabled)
          .map(({ id, label, onClick }) => ({ id: `view-${id}`, title: label, run: onClick })),
        { id: "sort", title: t("bases.editView.sort"), run: () => openEditPanel("sort") },
        { id: "group", title: t("bases.editView.group"), run: () => openEditPanel("group") },
      ]
    : [];
  const shownColumnIds = new Set(viewEdits?.columns.map(({ id }) => id));
  const columnChoices: ColumnChoices = viewEdits
    ? {
        columns: viewEdits.options(listedColumns).filter(({ id }) => id !== NAME_COLUMN_ID),
        isShown: (columnId) => shownColumnIds.has(columnId),
        disabled: isLocked,
        onToggle: (columnId) => viewEdits.change({ type: shownColumnIds.has(columnId) ? "hide-column" : "show-column", columnId }),
      }
    : {
        columns: allColumns.slice(1),
        isShown: (columnId) => !hiddenColumns.has(columnId),
        onToggle: (columnId) => showColumns(toggled(hiddenColumns, columnId)),
      };
  const openColumns = () => (viewEdits && isPhone ? openEditPanel("sort") : openColumnMenu(true));
  const commands: ViewerCommand[] = [
    ...[editAction, saveAction]
      .filter((action) => action !== null)
      .filter(({ disabled }) => !disabled)
      .map(({ id, label, onClick }) => ({ id, title: label, run: onClick })),
    ...views
      .filter(({ id }) => id !== activeViewId)
      .map(({ id, name }) => ({ id: `view-${id}`, title: t("bases.openView", { name }), run: inBar(() => changeView(id)) })),
    ...editCommands,
    ...(columnChoices.columns.length > 0 ? [{ id: "columns", title: t("bases.columns"), run: openColumns }] : []),
    // The search for "refresh" must show the quick command first.
    { id: refreshShortcut.id, title: refreshShortcut.description, run: data.refresh },
    ...menuActions.map(({ id, label, onClick }) => ({ id, title: label, run: onClick })),
    ...(isChanged ? [{ id: "reset-view", title: t("bases.resetView"), run: resetView }] : []),
  ];

  const { toolbarBg, toolbarText } = getViewerColors(currentTheme, "markdown");
  const resultCount = result?.order.length ?? 0;
  const progressText = status && update && !status.complete ? describeProgress(update) : "";
  const resultText = result ? t("bases.count", { count: resultCount, countText: formatLocalizedNumber(resultCount) }) : "";
  const statusText = (showLoading && progressText) || resultText || (showLoading ? t("bases.opening") : "");
  const failedEdits = [...failedCells.values()];
  const updateNotice = view ? describeUpdate() : null;
  const isEmpty = view !== null && resultCount === 0 && !data.loading && (status?.complete || !update);
  const sheetRow = data.rows.find(({ id }) => id === sheetRowId) ?? null;
  // Without its row, the sheet is not visible. It must not hold new results anymore.
  const hasLostRow = sheetRowId !== null && sheetRow === null;
  useEffect(() => {
    if (hasLostRow) setSheetRowId(null);
  }, [hasLostRow]);
  const rowOf = (request: TableMenuRequest | null) => rows[items[request?.position.item ?? -1] ?? -1];
  const menuColumnIndex = menu ? columns.findIndex(({ id }) => id === menu.columnId) : -1;
  const menuColumn = columns[menuColumnIndex];
  const summaryColumn = viewEdits?.columns.find(({ id }) => id === summaryMenu?.columnId);
  const currentSummary = viewEdits && summaryColumn ? summaryOf(viewEdits.view, summaryColumn.id) : null;
  const cellsReadOnly: TableReadOnlyReason | null = isEditView || editing?.isStarting ? "edit-view" : readOnly ? "connection" : null;
  const isReadOnly = readOnly || Boolean(editing?.isReadOnly);

  function headerEdits({ id, label }: BaseColumn): HeaderEdits | undefined {
    if (!viewEdits) return;
    const { columns: viewColumns, view: editedView } = viewEdits;
    const index = viewColumns.findIndex((column) => column.id === id);
    const summary = summaryOf(editedView, id);
    const step = (direction: "left" | "right") => ((direction === "right") === (i18n.dir() === "ltr") ? 1 : -1);
    const canMove = (direction: "left" | "right") => index + step(direction) > 0 && index + step(direction) < viewColumns.length;
    return {
      isLocked: viewEdits.isLocked,
      summary: summary === null ? t("bases.editView.noSummary") : summaryLabel(t, summary),
      canMoveLeft: canMove("left"),
      canMoveRight: canMove("right"),
      onRename: () => setQuestion({ type: "rename-column", columnId: id, name: label }),
      onSummary: () => menu && setSummaryMenu({ columnId: id, anchor: menu.anchor }),
      // The next column after the move. To the end, this is the second one after the current position.
      onMove: (direction) => moveColumn(id, viewColumns[step(direction) > 0 ? index + 2 : index - 1]?.id ?? null),
    };
  }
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

  return (
    <Box
      ref={surfaceRef}
      dir={i18n.dir()}
      sx={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, bgcolor: "background.default", color: "text.primary" }}
    >
      <ViewerControls
        filename={title}
        filenameAdornment={
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            {editing?.isDirty && <UnsavedChangesDot color={toolbarText} isMobile={isPhone} />}
            {isReadOnly && (
              <ViewerFilenameBadge label={t("settings.connectionDialog.accessMode.readOnlyLabel")} toolbarText={toolbarText} />
            )}
          </Box>
        }
        phoneStatus={{ readOnly: isReadOnly, unsaved: editing?.isDirty }}
        reserveSave={editing !== undefined}
        config={{}}
        onClose={onClose}
        toolbarBackground={toolbarBg}
        toolbarText={toolbarText}
        toolbarAccessory={
          <IconButton
            color="inherit"
            onClick={() => (searchOpen ? closeSearch() : openSearch())}
            aria-label={t("common.search.action")}
            aria-expanded={searchOpen}
            title={withShortcut(COMMON_SHORTCUTS.SEARCH)}
          >
            <Search />
          </IconButton>
        }
        desktopActions={{
          primary: saveAction ?? editAction ?? undefined,
          // The button keeps the focus after a save.
          keepPrimaryFocusable: true,
          menu: [...menuActions, helpAction],
        }}
        phoneActions={[
          { id: "search", label: t("common.search.action"), icon: <Search />, onClick: openSearch, opens: "find" },
          ...[editAction, saveAction].filter((action) => action !== null),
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
          // Without the padding. So the bar has its full height also before the first control appears.
          boxSizing: "content-box",
          minHeight: barControlHeight(isTouch),
          flexShrink: 0,
        })}
      >
        {/* The order is the same as in Obsidian: the view and its results at the start, and the controls at the end. */}
        {base && activeView && (
          <Box sx={{ display: "flex", minWidth: 0, ...(isPhone && COMPACT_VIEW_NAME_SX) }}>
            <BaseViewMenu
              views={views}
              activeId={activeViewId}
              actions={viewActions}
              isPhone={isPhone}
              isTouch={isTouch}
              onChange={changeView}
              onClosed={focusTable}
            />
          </Box>
        )}
        <Typography
          variant="body2"
          noWrap
          title={statusText}
          sx={{
            flexShrink: 1,
            minWidth: 0,
            fontVariantNumeric: "tabular-nums",
            // The progress of the first reading is more important than the height of the bar.
            ...(isPhone && statusText === resultText && COMPACT_TEXT_SX),
          }}
        >
          {statusText}
        </Typography>
        {showLoading && !progressText && (
          <CircularProgress
            size={16}
            aria-label={t("bases.updating")}
            sx={{ flexShrink: 0, "@media (prefers-reduced-motion: reduce)": { "&, & .MuiCircularProgress-circle": { animation: "none" } } }}
          />
        )}
        {view && status && <BaseNotices status={status} otherLayout={view.settings.otherLayout} isPhone={isPhone} isTouch={isTouch} />}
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
        {data.needsUpdate && (
          <BaseBarNotice
            role="status"
            message={t("bases.newResults")}
            actions={[{ id: "show", label: t("bases.showResults"), onClick: inBar(data.showWaiting) }]}
            isPhone={isPhone}
            isTouch={isTouch}
          />
        )}
        {/* These buttons are before the menu, so that it stays in place when they appear. */}
        <Box sx={{ display: "flex", alignItems: "center", gap: isPhone ? 0 : 1, flexShrink: 0, marginInlineStart: "auto" }}>
          {isChanged && view && (
            <BaseBarButton label={t("bases.resetView")} icon={<Undo />} isPhone={isPhone} isTouch={isTouch} onClick={resetView} />
          )}
          {showRefresh && (
            <BaseBarButton
              label={refreshShortcut.description}
              title={withShortcut(refreshShortcut)}
              icon={<Refresh />}
              disabled={data.refreshing || update !== null}
              isPhone={isPhone}
              isTouch={isTouch}
              onClick={inBar(data.refresh)}
            />
          )}
          {viewEdits && (
            <BaseEditControls
              edits={viewEdits}
              open={editPanel}
              columnChoices={columnChoices}
              isPhone={isPhone}
              isTouch={isTouch}
              onOpenChange={openEditPanel}
              onClosed={focusTable}
              onSort={changeSort}
              onGroup={changeGroup}
              onMoved={announcePosition}
            />
          )}
          {(viewEdits ? !isPhone : view) && (
            <BaseColumnMenu
              choices={columnChoices}
              open={columnMenuOpen}
              isPhone={isPhone}
              isTouch={isTouch}
              onOpenChange={openColumnMenu}
              onShowAll={viewEdits ? undefined : () => showColumns(NO_HIDDEN_COLUMNS)}
              onClosed={focusTable}
            />
          )}
        </Box>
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
        {/* The table shows the new value, so a visible message for each save is not necessary. */}
        <Box role="status" sx={visuallyHidden}>
          {announcement}
        </Box>
        {/* Progress steps are too many to announce. */}
        <Box role="status" sx={visuallyHidden}>
          {!data.loading && !update && resultText}
        </Box>
      </Box>

      <Box sx={{ position: "relative", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <ViewerProgress variant="line" message={editing?.isStarting ? t("viewer.text.acquiring") : null} />
        {view && result && (
          <BaseTable
            ref={tableRef}
            label={t("bases.tableLabel", { view: activeView?.name ?? title })}
            columns={columns}
            rows={rows}
            items={items}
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
            measure={measure.cell}
            measureSummaryLabel={measure.summaryLabel}
            failedCells={failedCells}
            active={active}
            opensRowOnTap={isPhone}
            readOnly={cellsReadOnly}
            editsView={viewEdits !== null}
            tags={status?.tags ?? []}
            findFiles={findFiles}
            initialScroll={initial?.scroll ?? START}
            onScroll={(position) => {
              scroll.current = position;
            }}
            onActiveChange={moveActive}
            onSort={(columnId, add) => changeSort(nextSort(shownSort, columnId, add))}
            onToggleGroup={toggleGroup}
            onOpenFile={openFileFrom}
            onShowRow={(row) => setSheetRowId(row.id)}
            onEditingChange={setIsEditing}
            onEdit={(row, index, value, previous) => editCell(row, columns[index], value, previous)}
            onEditRefused={refuseEdit}
            onChooseType={setTypeMenu}
            onUndo={isEditView ? () => setMessage(t("bases.edit.readOnlyEditView")) : undoEdit}
            onResize={resizeColumn}
            onResizeEnd={saveWidth}
            onMoveColumn={moveColumn}
            onFitColumn={fitColumn}
            onMenu={(request) => setMenu({ ...request, columnId: columns[request.position.column]?.id })}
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
        isNameColumn={menuColumnIndex === 0}
        column={menuColumn}
        row={rowOf(menu)}
        sort={shownSort}
        width={widths[menuColumnIndex] ?? 0}
        readOnly={cellsReadOnly}
        edits={menuColumn && headerEdits(menuColumn)}
        onClose={() => setMenu(null)}
        onSort={changeSort}
        onFit={fitColumn}
        onResize={setColumnWidth}
        onHide={hideColumn}
        onOpenRow={(row) => onOpenNote(row.id)}
        onCopy={(row, index) => void navigator.clipboard?.writeText(cellText(t, format, row.cells[index] ?? null))}
        onEdit={(position) => tableRef.current?.startEditing(position)}
      />
      <CellTypeMenu
        anchor={typeMenu?.anchor}
        column={columns[typeMenu?.position.column ?? -1]?.label ?? ""}
        onClose={() => setTypeMenu(null)}
        onChoose={(type) => typeMenu && tableRef.current?.startEditing(typeMenu.position, type)}
      />
      {viewEdits && (
        <>
          <SummaryMenu
            anchor={summaryColumn && summaryMenu?.anchor}
            column={summaryColumn?.label ?? ""}
            choices={summaryChoices(viewEdits.base, summaryColumn?.type ?? null, currentSummary).map((name) => ({
              name,
              label: summaryLabel(t, name),
            }))}
            current={currentSummary}
            onClose={() => setSummaryMenu(null)}
            onChoose={(summary) => summaryColumn && viewEdits.change({ type: "summary", columnId: summaryColumn.id, summary })}
          />
          <BaseEditDialogs
            question={question}
            edits={viewEdits}
            onClose={() => setQuestion(null)}
            onClosed={focusTable}
            onAnswer={answerQuestion}
          />
        </>
      )}
      <BaseRowSheet
        row={sheetRow}
        rows={data.rows}
        columns={allColumns}
        failedCells={failedCells}
        readOnly={cellsReadOnly}
        tags={status?.tags ?? []}
        findFiles={findFiles}
        format={format}
        onClose={() => setSheetRowId(null)}
        onOpenFile={(path) => {
          setSheetRowId(null);
          onOpenNote(path);
        }}
        onEdit={(row, index, value, previous) => editCell(row, allColumns[index], value, previous)}
      />
      <ViewerCommandPalette open={showCommands} onClose={() => setShowCommands(false)} shortcuts={shortcuts} commands={commands} />
      <KeyboardShortcutsHelp
        open={showHelp}
        onClose={() => setShowHelp(false)}
        shortcuts={[...shortcuts, ...HELP_SHORTCUTS.filter(({ helpGroup }) => !isEditView || helpGroup !== CELL_EDITING)]}
        title={t("keyboardShortcutsHelp.titles.baseViewer")}
        container={viewerFullscreenContainer}
      />
    </Box>
  );
}

/** These keys do nothing in **Edit view**. */
const CELL_EDITING: ShortcutHelpGroup = "editing";
/** The table handles these keys itself. */
const HELP_SHORTCUTS: readonly KeyboardShortcut[] = Object.values(BASE_TABLE_SHORTCUTS).map((shortcut) => ({
  ...shortcut,
  handler: () => {},
}));
