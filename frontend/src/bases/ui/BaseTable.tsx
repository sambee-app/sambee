// biome-ignore-all lint/a11y/useSemanticElements: A virtualized grid positions its rows, which table elements do not support.
// biome-ignore-all lint/a11y/useAriaPropsSupportedByRole: The rule does not evaluate the role of cells that depends on the column.
// biome-ignore-all lint/a11y/useFocusableInteractive: The grid keeps the focus and refers to the current cell with aria-activedescendant.
import { Box, useTheme } from "@mui/material";
import { visuallyHidden } from "@mui/utils";
import { defaultRangeExtractor, type Range, useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import {
  type ClipboardEvent,
  type CSSProperties,
  forwardRef,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type PointerEvent,
  useCallback,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { BASE_TABLE_SHORTCUTS } from "../../config/keyboardShortcuts";
import { matchesKeyboardShortcut } from "../../hooks/useKeyboardShortcuts";
import { useSambeeTheme } from "../../theme";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import type { LinkValue } from "../links";
import { type BaseColumn, type BaseGroup, type BaseRow, type BaseSummaries, cellKey, type SortKey } from "../protocol";
import type { TagCount } from "../tagSuggestions";
import type { CellFormatter, CellType, CellValue } from "../values";
import { BaseCellContent, CELL_ACTION_ATTRIBUTE, type CellAction } from "./BaseCell";
import { type AfterEdit, BaseCellEditor } from "./BaseCellEditor";
import { cellText, summaryLabels } from "./baseText";
import { clampColumnWidth, innerWidth } from "./columnWidths";
import { ColumnIcon } from "./propertyIcons";
import { BASE_TABLE } from "./tableConstants";
import {
  type CellSuggestions,
  cellSuggestions,
  type EditRefusal,
  editedType,
  editRefusal,
  groupIndexOfItem,
  groupPositionFor,
  HEADER_ITEM,
  isGroupItem,
  shownType,
  type TableItems,
  type TableReadOnlyReason,
  type TextMeasurer,
  toggledCheckbox,
} from "./tableModel";
import { getBaseTableStyles } from "./tableStyles";
import { useColumnMove } from "./useColumnMove";

export interface CellPosition {
  /** Position in the table items, or `HEADER_ITEM`. */
  item: number;
  column: number;
}

export interface TableMenuRequest {
  position: CellPosition;
  anchor: { left: number; top: number };
}

export interface BaseTableHandle {
  focus: () => void;
  scrollToTop: () => void;
  /** Makes a cell the current one. */
  showCell: (position: CellPosition) => void;
  /** `type` is necessary only for an empty cell in a column without values. See `onChooseType`. */
  startEditing: (position: CellPosition, type?: CellType) => void;
}

export interface ScrollPosition {
  left: number;
  top: number;
}

export interface BaseTableProps {
  label: string;
  columns: readonly BaseColumn[];
  rows: readonly BaseRow[];
  items: TableItems;
  groupPositions: readonly number[];
  groups: readonly BaseGroup[] | null;
  /** IDs of groups. */
  collapsedGroups: ReadonlySet<string>;
  summaries: BaseSummaries;
  sort: readonly SortKey[];
  widths: readonly number[];
  rowHeight: number;
  headerHeight: number;
  lines: number;
  search: string;
  format: CellFormatter;
  measure: TextMeasurer;
  measureSummaryLabel: TextMeasurer;
  /** Keys of cells with a failed save. See `cellKey`. */
  failedCells: ReadonlyMap<string, unknown>;
  active: CellPosition;
  /** Tapping a row opens its details instead of selecting a cell. */
  opensRowOnTap: boolean;
  /** Why the user cannot change the cells. */
  readOnly: TableReadOnlyReason | null;
  /** **Edit view**: a click on a header opens its menu, and the user can drag it to another position. */
  editsView: boolean;
  /** For suggestions in cells. */
  tags: readonly TagCount[];
  findFiles: (rowId: string, text: string) => Promise<readonly LinkValue[]>;
  /** The table uses this position only when it appears. */
  initialScroll: ScrollPosition;
  onScroll: (position: ScrollPosition) => void;
  onActiveChange: (position: CellPosition) => void;
  onSort: (columnId: string, add: boolean) => void;
  onToggleGroup: (id: string) => void;
  /** A file takes the place of the table, so the current cell does not move to `position`. */
  onOpenFile: (path: string, position: CellPosition) => void;
  onShowRow: (row: BaseRow) => void;
  /** While the user edits a cell, new results must not move the rows. */
  onEditingChange: (isEditing: boolean) => void;
  /** `previous` is the value at the start of the edit. */
  onEdit: (row: BaseRow, column: number, value: CellValue, previous: CellValue) => void;
  onEditRefused: (refusal: EditRefusal, column: BaseColumn, row: BaseRow) => void;
  /** The column has no values, so the user must choose the type of the new one. */
  onChooseType: (request: TableMenuRequest) => void;
  onUndo: () => void;
  onResize: (columnId: string, width: number) => void;
  /** The user released the edge of the column. */
  onResizeEnd: (columnId: string, width: number) => void;
  /** `before` is the next column after the move. `null` moves the column to the end. */
  onMoveColumn: (columnId: string, before: string | null) => void;
  onFitColumn: (columnId: string) => void;
  onMenu: (request: TableMenuRequest) => void;
}

const NO_ITEM = -1;
const EXPAND_PATH = "M7 10l5 5 5-5z";
const SORT_PATH = "M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6z";
/** Only the chevron, without the empty space around it. */
const SORT_VIEW_BOX = "6 8 12 8.5";

const cellClass = (column: BaseColumn, index: number, ...states: (string | false)[]) =>
  ["base-cell", `base-cell-${index === 0 ? "name" : shownType(column)}`, index === 0 && "base-cell-sticky", ...states]
    .filter(Boolean)
    .join(" ");

/** The first column is always visible. The other columns come from the virtualizer, which starts after the first column. */
interface ColumnSlot {
  index: number;
  style: CSSProperties;
}

function useColumnSlots(widths: readonly number[], virtualColumns: readonly VirtualItem[]): readonly ColumnSlot[] {
  return useMemo(() => {
    const nameWidth = widths[0] ?? 0;
    return [
      { index: 0, style: { width: nameWidth } },
      ...virtualColumns.map(({ index, start, size }) => ({
        index: index + 1,
        style: { width: size, insetInlineStart: nameWidth + start },
      })),
    ];
  }, [virtualColumns, widths]);
}

/** New results can move the row during an edit, so the position is not enough. */
interface EditingState {
  rowId: string;
  column: number;
  type: CellType;
  /** The value at the start. The row can get a new one during the edit. */
  value: CellValue;
  suggestions: CellSuggestions;
}

interface BodyRowProps {
  id: string;
  row: BaseRow;
  item: number;
  rowIndex: number;
  level: number | undefined;
  top: number;
  height: number;
  lines: number;
  columns: readonly BaseColumn[];
  slots: readonly ColumnSlot[];
  widths: readonly number[];
  activeColumn: number | null;
  editing: EditingState | null;
  failedCells: ReadonlyMap<string, unknown>;
  readOnly: TableReadOnlyReason | null;
  search: string;
  format: CellFormatter;
  measure: TextMeasurer;
  onCommit: (value: CellValue, after: AfterEdit) => void;
  onCancel: () => void;
}

const BodyRow = memo(function BodyRow({
  id,
  row,
  item,
  rowIndex,
  level,
  top,
  height,
  lines,
  columns,
  slots,
  widths,
  activeColumn,
  editing,
  failedCells,
  readOnly,
  search,
  format,
  measure,
  onCommit,
  onCancel,
}: BodyRowProps) {
  return (
    <div
      role="row"
      aria-rowindex={rowIndex}
      aria-level={level}
      className={["base-row", activeColumn !== null && "base-row-active", editing && "base-row-editing", lines > 1 && "base-tall"]
        .filter(Boolean)
        .join(" ")}
      style={{ top, height, width: "100%" }}
    >
      {slots.map(({ index, style }) => {
        const column = columns[index];
        if (!column) return null;
        const value = row.cells[index] ?? null;
        const isActive = activeColumn === index;
        const isEditing = editing?.column === index;
        const isFailed = failedCells.size > 0 && failedCells.has(cellKey(row.id, column.id));
        return (
          <div
            key={column.id}
            id={`${id}-${item}-${index}`}
            role={index === 0 ? "rowheader" : "gridcell"}
            aria-colindex={index + 1}
            aria-readonly={editRefusal(column, row, value, readOnly) !== null}
            aria-invalid={isFailed || undefined}
            data-item={item}
            data-column={index}
            className={cellClass(
              column,
              index,
              isActive && "base-cell-active",
              isEditing && "base-cell-editing",
              isFailed && "base-cell-failed"
            )}
            style={style}
          >
            {isEditing ? (
              <div className="base-editor" style={{ minHeight: height }}>
                <BaseCellEditor
                  column={column.label}
                  type={editing.type}
                  value={editing.value}
                  suggestions={editing.suggestions}
                  onCommit={onCommit}
                  onCancel={onCancel}
                />
              </div>
            ) : (
              <BaseCellContent
                value={value}
                isName={index === 0}
                width={widths[index] ?? 0}
                lines={lines}
                search={search}
                format={format}
                measure={measure}
              />
            )}
          </div>
        );
      })}
    </div>
  );
});

/**
 * The label is above the value, or its abbreviation if the column is too narrow. The tooltip and screen readers get the
 * full label.
 */
function SummaryValue({
  summaries,
  column,
  format,
  fitsLabel,
  hideEmpty = false,
}: {
  summaries: BaseSummaries;
  column: BaseColumn;
  format: CellFormatter;
  fitsLabel: (label: string) => boolean;
  /** Without a value, the label is not visible. */
  hideEmpty?: boolean;
}) {
  const { t } = useTranslation();
  const summary = summaries[column.id];
  if (!summary) return null;
  const { full, short } = summaryLabels(t, summary);
  const value = cellText(t, format, summary.value);
  if (hideEmpty && value === "") return null;
  const title = `${full}\n${value}`;
  return (
    <>
      <span style={visuallyHidden}>{full}</span>
      <span className="base-text base-summary-label" title={title} aria-hidden="true">
        {fitsLabel(full) ? full : short}
      </span>
      <span className="base-text base-summary-value" title={title}>
        {value}
      </span>
    </>
  );
}

function closestCell(target: EventTarget | null): CellPosition | null {
  const cell = target instanceof Element ? target.closest<HTMLElement>("[data-item][data-column]") : null;
  if (!cell) return null;
  return { item: Number(cell.dataset["item"]), column: Number(cell.dataset["column"]) };
}

const clickedAction = (target: EventTarget | null): CellAction | null =>
  target instanceof Element
    ? ((target.closest(`[${CELL_ACTION_ATTRIBUTE}]`)?.getAttribute(CELL_ACTION_ATTRIBUTE) as CellAction | undefined) ?? null)
    : null;

/**
 * The table follows the ARIA grid pattern. The focus stays on the grid, and `aria-activedescendant`
 * points to the current cell. Thus, scrolling can remove rows from the page without losing the focus.
 */
export const BaseTable = forwardRef<BaseTableHandle, BaseTableProps>(function BaseTable(props, ref) {
  const {
    label,
    columns,
    rows,
    items,
    groupPositions,
    groups,
    collapsedGroups,
    summaries,
    sort,
    widths,
    rowHeight,
    headerHeight,
    lines,
    search,
    format,
    measure,
    measureSummaryLabel,
    failedCells,
    active,
    opensRowOnTap,
    readOnly,
    editsView,
    initialScroll,
    onEditingChange,
  } = props;
  const { t, i18n } = useTranslation();
  const theme = useTheme();
  const { currentTheme } = useSambeeTheme();
  const id = useId();
  const gridRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const styles = useMemo(() => getBaseTableStyles(theme, currentTheme), [theme, currentTheme]);
  const isRtl = i18n.dir() === "rtl";
  const nameWidth = widths[0] ?? 0;
  const hasSummaries = Object.keys(summaries).length > 0;
  const summaryHeight = hasSummaries ? Math.max(headerHeight, BASE_TABLE.SUMMARY_HEIGHT_PX) : 0;
  const groupHeight = hasSummaries ? Math.max(rowHeight, BASE_TABLE.SUMMARY_HEIGHT_PX) : rowHeight;
  const fitsLabel = (index: number) => (text: string) => measureSummaryLabel(text) <= innerWidth(widths[index] ?? 0);

  const isEditing = editing !== null;
  useLayoutEffect(() => {
    onEditingChange(isEditing);
    return () => onEditingChange(false);
  }, [isEditing, onEditingChange]);

  const editedRowId = editing?.rowId;
  const editedItem = useMemo(
    () => (editedRowId === undefined ? NO_ITEM : items.findIndex((value) => !isGroupItem(value) && rows[value]?.id === editedRowId)),
    [editedRowId, items, rows]
  );
  useLayoutEffect(() => {
    if (editedRowId === undefined || editedItem !== NO_ITEM) return;
    // New results do not contain this row, so its editor is gone. The grid must accept keys again.
    setEditing(null);
    gridRef.current?.focus({ preventScroll: true });
  }, [editedRowId, editedItem]);

  const stickyGroupRef = useRef<number | null>(null);
  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => gridRef.current,
    estimateSize: (item) => (isGroupItem(items[item] ?? 0) ? groupHeight : rowHeight),
    overscan: BASE_TABLE.ROW_OVERSCAN,
    initialOffset: initialScroll.top,
    // The header and the summaries cover the edges of the scroll area.
    scrollPaddingStart: groups ? groupHeight : 0,
    scrollPaddingEnd: headerHeight + summaryHeight,
    rangeExtractor: useCallback(
      (range: Range) => {
        stickyGroupRef.current = groupPositionFor(groupPositions, range.startIndex);
        // Keep the current cell in the page, because the focused grid refers to it. Also keep the editor with its text.
        const extra = [stickyGroupRef.current, active.item, editedItem].filter(
          (item): item is number => item !== null && item >= 0 && item < range.count
        );
        return [...new Set([...extra, ...defaultRangeExtractor(range)])].sort((left, right) => left - right);
      },
      [groupPositions, active.item, editedItem]
    ),
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    isRtl,
    count: Math.max(columns.length - 1, 0),
    getScrollElement: () => gridRef.current,
    estimateSize: (index) => widths[index + 1] ?? BASE_TABLE.MIN_COLUMN_WIDTH_PX,
    overscan: BASE_TABLE.COLUMN_OVERSCAN,
    initialOffset: initialScroll.left,
    scrollPaddingEnd: nameWidth,
    rangeExtractor: useCallback(
      (range: Range) => {
        const current = active.column - 1;
        const visible = defaultRangeExtractor(range);
        return current < 0 || current >= range.count || visible.includes(current)
          ? visible
          : [...visible, current].sort((left, right) => left - right);
      },
      [active.column]
    ),
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: The virtualizers keep old sizes until they measure again.
  useLayoutEffect(() => {
    rowVirtualizer.measure();
  }, [rowHeight, groupHeight, items, rowVirtualizer]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The virtualizers keep old sizes until they measure again.
  useLayoutEffect(() => {
    columnVirtualizer.measure();
  }, [widths, columnVirtualizer]);

  const slots = useColumnSlots(widths, columnVirtualizer.getVirtualItems());
  const totalWidth = nameWidth + columnVirtualizer.getTotalSize();

  const scrollToCell = useCallback(
    ({ item, column }: CellPosition) => {
      if (item >= 0) rowVirtualizer.scrollToIndex(item, { align: "auto" });
      if (column > 0) columnVirtualizer.scrollToIndex(column - 1, { align: "auto" });
    },
    [rowVirtualizer, columnVirtualizer]
  );

  const rowAt = useCallback(
    (item: number): BaseRow | null => {
      const value = items[item];
      return value === undefined || isGroupItem(value) ? null : (rows[value] ?? null);
    },
    [items, rows]
  );

  const moveTo = (item: number, column: number) => {
    const next = {
      item: Math.min(Math.max(item, HEADER_ITEM), items.length - 1),
      column: Math.min(Math.max(column, 0), columns.length - 1),
    };
    props.onActiveChange(next);
    scrollToCell(next);
  };

  const startEditing = (position: CellPosition, chosenType?: CellType) => {
    const row = rowAt(position.item);
    const column = columns[position.column];
    if (!row || !column) return;
    const value = row.cells[position.column] ?? null;
    const refusal = editRefusal(column, row, value, readOnly);
    if (refusal) {
      props.onEditRefused(refusal, column, row);
      return;
    }
    const type = chosenType ?? editedType(column, position.column, value, rows);
    if (type === null) {
      const anchor = anchorOf(position);
      if (anchor) props.onChooseType({ position, anchor });
      return;
    }
    if (type === "checkbox") {
      props.onEdit(row, position.column, toggledCheckbox(value), value);
      return;
    }
    props.onActiveChange(position);
    scrollToCell(position);
    const findFiles = (text: string) => props.findFiles(row.id, text);
    const suggestions = cellSuggestions(rows, position.column, type, { tags: props.tags, findFiles });
    setEditing({ rowId: row.id, column: position.column, type, value, suggestions });
  };

  const commitEdit = (value: CellValue, after: AfterEdit) => {
    if (!editing) return;
    const row = rowAt(editedItem);
    setEditing(null);
    gridRef.current?.focus({ preventScroll: true });
    if (row) props.onEdit(row, editing.column, value, editing.value);
    if (after === "next") {
      const isLast = editing.column === columns.length - 1;
      moveTo(isLast ? editedItem + 1 : editedItem, isLast ? 0 : editing.column + 1);
    }
  };
  const cancelEdit = () => {
    setEditing(null);
    gridRef.current?.focus({ preventScroll: true });
  };

  // Stable callbacks let the rows skip a render while the user scrolls.
  const latest = useRef({ commitEdit, cancelEdit });
  latest.current = { commitEdit, cancelEdit };
  const handleCommit = useCallback((value: CellValue, after: AfterEdit) => latest.current.commitEdit(value, after), []);
  const handleCancel = useCallback(() => latest.current.cancelEdit(), []);

  useImperativeHandle(ref, () => ({
    focus: () => gridRef.current?.focus({ preventScroll: true }),
    scrollToTop: () => rowVirtualizer.scrollToOffset(0),
    showCell: ({ item, column }) => moveTo(item, column),
    startEditing,
  }));

  const toggleGroup = (item: number) => {
    const group = groups?.[groupIndexOfItem(items[item] ?? 0)];
    if (group) props.onToggleGroup(group.id);
  };
  const isCollapsed = (item: number) => {
    const group = groups?.[groupIndexOfItem(items[item] ?? 0)];
    return group !== undefined && collapsedGroups.has(group.id);
  };
  const isGroupAt = (item: number) => item >= 0 && isGroupItem(items[item] ?? 0);

  /** `add` keeps the other sort keys. */
  const activateHeader = (position: CellPosition, add: boolean) => {
    const column = columns[position.column];
    if (editsView && !add) openMenuAtCell(position);
    else if (column) props.onSort(column.id, add);
  };

  const activate = (position: CellPosition) => {
    if (position.item === HEADER_ITEM) return activateHeader(position, false);
    if (isGroupAt(position.item)) return toggleGroup(position.item);
    const row = rowAt(position.item);
    if (!row) return;
    const value = row.cells[position.column] ?? null;
    if (position.column === 0) props.onOpenFile(row.id, position);
    else if (value?.type === "link" && value.target !== null) props.onOpenFile(value.target, position);
    else startEditing(position);
  };

  const cellId = ({ item, column }: CellPosition) => (isGroupAt(item) ? `${id}-${item}` : `${id}-${item}-${column}`);
  /** The position of a menu below a cell. */
  function anchorOf(position: CellPosition): TableMenuRequest["anchor"] | null {
    const cell = document.getElementById(position.item === HEADER_ITEM ? `${id}-header-${position.column}` : cellId(position));
    const rect = cell?.getBoundingClientRect();
    return rect ? { left: isRtl ? rect.right : rect.left, top: rect.bottom } : null;
  }
  const openMenuAtCell = (position: CellPosition) => {
    const anchor = anchorOf(position);
    if (anchor) props.onMenu({ position, anchor });
  };
  const isCheckboxAt = (position: CellPosition) => {
    const cell = columns[position.column];
    const value = rowAt(position.item)?.cells[position.column] ?? null;
    return cell !== undefined && editedType(cell, position.column, value, rows) === "checkbox";
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.target !== event.currentTarget) return;
    const { item, column } = active;
    // Group titles can be higher than rows. The page then has fewer lines, so that the user does not miss a line.
    const lineHeight = groups ? groupHeight : rowHeight;
    const pageItems = Math.max(
      1,
      Math.floor((event.currentTarget.clientHeight - headerHeight - summaryHeight) / lineHeight) - (groups ? 2 : 1)
    );
    const native = event.nativeEvent;
    const forward = isRtl ? -1 : 1;
    const keys = BASE_TABLE_SHORTCUTS;
    const moveSideways = (step: number) => {
      if (!isGroupAt(item)) return moveTo(item, column + step);
      if (isCollapsed(item) === step > 0) toggleGroup(item);
    };
    const actions: readonly [Parameters<typeof matchesKeyboardShortcut>[1], () => void][] = [
      [keys.NEXT_ROW, () => moveTo(item + 1, column)],
      [keys.PREVIOUS_ROW, () => moveTo(item - 1, column)],
      [keys.RIGHT_CELL, () => moveSideways(forward)],
      [keys.LEFT_CELL, () => moveSideways(-forward)],
      [keys.FIRST_CELL, () => moveTo(item, 0)],
      [keys.LAST_CELL, () => moveTo(item, columns.length - 1)],
      [keys.FIRST_ROW, () => moveTo(0, column)],
      [keys.LAST_ROW, () => moveTo(items.length - 1, column)],
      [keys.PAGE_DOWN, () => moveTo(item + pageItems, column)],
      [keys.PAGE_UP, () => moveTo(Math.max(item - pageItems, 0), column)],
      [keys.OPEN, () => activate(active)],
      [keys.ADD_SORT, () => item === HEADER_ITEM && activateHeader(active, true)],
      [keys.EDIT_CELL, () => startEditing(active)],
      [keys.TOGGLE_CHECKBOX, () => (isGroupAt(item) ? toggleGroup(item) : isCheckboxAt(active) && startEditing(active))],
      [keys.UNDO_EDIT, props.onUndo],
      [keys.OPEN_MENU, () => openMenuAtCell(active)],
      [keys.OPEN_MENU_KEY, () => openMenuAtCell(active)],
    ];
    const action = actions.find(([shortcut]) => matchesKeyboardShortcut(native, shortcut));
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    action[1]();
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const position = closestCell(event.target);
    if (!position || (editing && editedItem === position.item && editing.column === position.column)) return;
    if (position.item === HEADER_ITEM) {
      props.onActiveChange(position);
      activateHeader(position, event.shiftKey);
      return;
    }
    if (isGroupAt(position.item)) {
      props.onActiveChange(position);
      toggleGroup(position.item);
      return;
    }
    const row = rowAt(position.item);
    if (!row) return;
    const action = clickedAction(event.target);
    if (!opensRowOnTap && (action === "open" || action === "follow")) return activate(position);
    props.onActiveChange(position);
    if (opensRowOnTap) props.onShowRow(row);
    else if (action === "toggle") startEditing(position);
  };

  const handleDoubleClick = (event: MouseEvent<HTMLDivElement>) => {
    const position = closestCell(event.target);
    if (editing || opensRowOnTap || !position || position.item === HEADER_ITEM || isGroupAt(position.item) || clickedAction(event.target)) {
      return;
    }
    startEditing(position);
  };

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    const position = closestCell(event.target);
    if (editing || !position || isGroupAt(position.item)) return;
    event.preventDefault();
    props.onActiveChange(position);
    props.onMenu({ position, anchor: { left: event.clientX, top: event.clientY } });
  };

  const handleCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    const value = rowAt(active.item)?.cells[active.column];
    if (editing || value === undefined) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", cellText(t, format, value));
  };

  /** The full text is in a tooltip only if the cell cuts it. */
  const handlePointerOver = (event: PointerEvent<HTMLDivElement>) => {
    const text = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-cut-text]") : null;
    if (!text || (text.title && !text.dataset["cutTitle"])) return;
    const isCut = text.scrollWidth > text.clientWidth || text.scrollHeight > text.clientHeight + 1;
    text.title = isCut ? (text.textContent ?? "") : "";
    text.dataset["cutTitle"] = "true";
  };

  const resize = useColumnResize(isRtl, props.onResize, props.onResizeEnd);
  const { move, start: startMove } = useColumnMove({
    enabled: editsView,
    isRtl,
    grid: gridRef,
    columns,
    widths,
    onMove: props.onMoveColumn,
  });

  const rowCount = items.length + 1 + (hasSummaries ? 1 : 0);
  const virtualRows = rowVirtualizer.getVirtualItems();
  const stickyGroup = stickyGroupRef.current;

  return (
    <Box
      ref={gridRef}
      role={groups ? "treegrid" : "grid"}
      tabIndex={0}
      dir={i18n.dir()}
      aria-label={label}
      aria-rowcount={rowCount}
      aria-colcount={columns.length}
      aria-activedescendant={active.item === HEADER_ITEM ? `${id}-header-${active.column}` : items.length > 0 ? cellId(active) : undefined}
      className={[opensRowOnTap && "base-compact", move && "base-moving"].filter(Boolean).join(" ") || undefined}
      sx={styles}
      style={{ "--base-lines": lines } as CSSProperties}
      onKeyDown={handleKeyDown}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
      onCopy={handleCopy}
      onPointerOver={handlePointerOver}
      onScroll={({ currentTarget }) => props.onScroll({ left: currentTarget.scrollLeft, top: currentTarget.scrollTop })}
    >
      <div className="base-header" role="row" aria-rowindex={1} style={{ height: headerHeight, width: totalWidth }}>
        {slots.map(({ index, style }) => {
          const column = columns[index];
          if (!column) return null;
          const sortIndex = sort.findIndex((key) => key.columnId === column.id);
          const sortKey = sort[sortIndex];
          return (
            <div
              key={column.id}
              id={`${id}-header-${index}`}
              role="columnheader"
              aria-colindex={index + 1}
              aria-sort={sortKey ? (sortKey.descending ? "descending" : "ascending") : undefined}
              aria-haspopup={editsView ? "menu" : undefined}
              data-item={HEADER_ITEM}
              data-column={index}
              className={cellClass(
                column,
                index,
                active.item === HEADER_ITEM && active.column === index && "base-cell-active",
                move?.columnId === column.id && "base-cell-moving"
              )}
              style={style}
              onPointerDown={(event) => startMove(event, index)}
            >
              <span className="base-heading">
                <ColumnIcon column={column} />
                <span className="base-text" data-cut-text>
                  {column.label}
                </span>
              </span>
              {sortKey && (
                <span className={sortKey.descending ? "base-sort base-sort-descending" : "base-sort"} aria-hidden="true">
                  <svg viewBox={SORT_VIEW_BOX} aria-hidden="true">
                    <path d={SORT_PATH} />
                  </svg>
                  {sort.length > 1 && <span>{sortIndex + 1}</span>}
                </span>
              )}
              <span
                className={resize.columnId === column.id ? "base-resize base-resizing" : "base-resize"}
                aria-hidden="true"
                onPointerDown={(event) => resize.start(event, column.id, widths[index] ?? 0)}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => {
                  event.stopPropagation();
                  props.onFitColumn(column.id);
                }}
              />
            </div>
          );
        })}
        {move && (
          <div
            className="base-move-target"
            style={{ insetInlineStart: move.target, height: gridRef.current?.clientHeight }}
            aria-hidden="true"
          />
        )}
      </div>

      <div className="base-body" role="rowgroup" style={{ height: rowVirtualizer.getTotalSize(), width: totalWidth }}>
        {virtualRows.map(({ index: item, start }) => {
          const value = items[item];
          if (value === undefined) return null;
          if (isGroupItem(value)) {
            const group = groups?.[groupIndexOfItem(value)];
            if (!group) return null;
            const collapsed = collapsedGroups.has(group.id);
            const isSticky = item === stickyGroup;
            const isActive = active.item === item;
            return (
              <div
                key={`group-${group.id}`}
                id={`${id}-${item}`}
                role="row"
                aria-rowindex={item + 2}
                aria-level={1}
                aria-expanded={!collapsed}
                data-item={item}
                data-column={0}
                className={isSticky ? "base-row base-group base-group-sticky" : "base-row base-group"}
                style={{ top: isSticky ? headerHeight : start, height: groupHeight, width: "100%" }}
              >
                {slots.map(({ index, style }) => {
                  const column = columns[index];
                  if (!column) return null;
                  return (
                    <div
                      key={column.id}
                      role={index === 0 ? "rowheader" : "gridcell"}
                      aria-colindex={index + 1}
                      className={cellClass(column, index, index > 0 ? "base-summary" : isActive && "base-cell-active")}
                      style={style}
                    >
                      {index === 0 ? (
                        <span className={collapsed ? "base-group-title base-group-collapsed" : "base-group-title"}>
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d={EXPAND_PATH} />
                          </svg>
                          <span className="base-text" data-cut-text>
                            {cellText(t, format, group.value) || t("bases.group.empty")}
                          </span>
                          <span className="base-group-count">{formatLocalizedNumber(group.count)}</span>
                        </span>
                      ) : (
                        <SummaryValue summaries={group.summaries} column={column} format={format} fitsLabel={fitsLabel(index)} hideEmpty />
                      )}
                    </div>
                  );
                })}
              </div>
            );
          }
          const row = rows[value];
          if (!row) return null;
          return (
            <BodyRow
              key={row.id}
              id={id}
              row={row}
              item={item}
              rowIndex={item + 2}
              level={groups ? 2 : undefined}
              top={start}
              height={rowHeight}
              lines={lines}
              columns={columns}
              slots={slots}
              widths={widths}
              activeColumn={active.item === item ? active.column : null}
              editing={editedItem === item ? editing : null}
              failedCells={failedCells}
              readOnly={readOnly}
              search={search}
              format={format}
              measure={measure}
              onCommit={handleCommit}
              onCancel={handleCancel}
            />
          );
        })}
      </div>

      {hasSummaries && (
        <div className="base-summaries" role="row" aria-rowindex={rowCount} style={{ height: summaryHeight, width: totalWidth }}>
          {slots.map(({ index, style }) => {
            const column = columns[index];
            return column ? (
              <div
                key={column.id}
                role="gridcell"
                aria-colindex={index + 1}
                className={cellClass(column, index, "base-summary")}
                style={style}
              >
                <SummaryValue summaries={summaries} column={column} format={format} fitsLabel={fitsLabel(index)} />
              </div>
            ) : null;
          })}
        </div>
      )}
    </Box>
  );
});

function useColumnResize(isRtl: boolean, onResize: BaseTableProps["onResize"], onEnd: BaseTableProps["onResizeEnd"]) {
  const [columnId, setColumnId] = useState<string | null>(null);
  const start = (event: PointerEvent<HTMLElement>, id: string, startWidth: number) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const startX = event.clientX;
    handle.setPointerCapture(event.pointerId);
    setColumnId(id);
    let width: number | null = null;
    const move = (moved: globalThis.PointerEvent) => {
      const distance = (moved.clientX - startX) * (isRtl ? -1 : 1);
      width = clampColumnWidth(startWidth + distance);
      onResize(id, width);
    };
    const stop = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", stop);
      handle.removeEventListener("pointercancel", stop);
      setColumnId(null);
      if (width !== null) onEnd(id, width);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", stop);
    handle.addEventListener("pointercancel", stop);
  };
  return { columnId, start };
}
