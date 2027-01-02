import { Check } from "@mui/icons-material";
import { Divider, ListItemIcon, ListItemText, Menu, MenuItem } from "@mui/material";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { MenuShortcut } from "../../components/MenuShortcut";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { BASE_TABLE_SHORTCUTS } from "../../config/keyboardShortcuts";
import { formatShortcut, KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { secondaryToolbarMenuPaperSx } from "../../theme/commonStyles";
import { type BaseColumn, type BaseRow, isNoteRow, type SortKey } from "../protocol";
import type { CellType } from "../values";
import type { CellPosition, TableMenuRequest } from "./BaseTable";
import { BASE_TABLE } from "./tableConstants";
import { editRefusal, HEADER_ITEM } from "./tableModel";

/** The types that the user can choose for the first value in a column, in the same order as for **Add property**. */
const NEW_VALUE_TYPES = ["text", "number", "checkbox", "date", "datetime", "list"] as const satisfies readonly CellType[];

interface MenuEntry {
  id: string;
  label: string;
  /** Does the same in the table, without the menu. */
  shortcut?: string;
  action: () => void;
  /** The user can select the entry several times. */
  keepOpen?: boolean;
  selected?: boolean;
  /** The entries are choices, and the user can select one of them. */
  checked?: boolean;
  disabled?: boolean;
  separated?: boolean;
}

interface EntryMenuProps {
  anchor: TableMenuRequest["anchor"] | undefined;
  open: boolean;
  label?: string;
  entries: readonly MenuEntry[];
  onClose: () => void;
}

function EntryMenu({ anchor, open, label, entries, onClose }: EntryMenuProps) {
  const { i18n } = useTranslation();
  const isOpen = open && entries.length > 0;
  const scope = useKeyboardShortcutScope(isOpen);
  // The menu returns the focus to the table when it closes. An action can move the focus only after that.
  const pendingAction = useRef<(() => void) | null>(null);
  const run = (action: () => void) => () => {
    pendingAction.current = action;
    onClose();
  };
  return (
    <Menu
      open={isOpen}
      onClose={onClose}
      container={viewerFullscreenContainer}
      dir={i18n.dir()}
      anchorReference="anchorPosition"
      anchorPosition={anchor}
      transitionDuration={0}
      onKeyDown={(event) => event.stopPropagation()}
      slotProps={{
        paper: { sx: secondaryToolbarMenuPaperSx },
        list: { [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope, "aria-label": label } as object,
        transition: {
          onExited: () => {
            const action = pendingAction.current;
            pendingAction.current = null;
            action?.();
          },
        },
      }}
    >
      {entries.flatMap(({ id, label: text, shortcut, action, keepOpen, selected, checked, disabled, separated }) => [
        ...(separated ? [<Divider key={`${id}-separator`} />] : []),
        <MenuItem
          key={id}
          selected={selected ?? checked}
          disabled={disabled}
          {...(checked !== undefined && { role: "menuitemradio", "aria-checked": checked })}
          onClick={keepOpen ? action : run(action)}
        >
          {checked !== undefined && <ListItemIcon>{checked && <Check fontSize="small" />}</ListItemIcon>}
          <ListItemText primary={text} />
          <MenuShortcut shortcut={shortcut} />
        </MenuItem>,
      ])}
    </Menu>
  );
}

/** The entries of a header that change more than the sort order and the width. */
export interface HeaderEdits {
  isLocked: boolean;
  /** The name of the current summary. */
  summary: string;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onRename: () => void;
  onSummary: () => void;
  onMove: (direction: "left" | "right") => void;
}

interface BaseTableMenuProps {
  request: TableMenuRequest | null;
  /** The name opens the note, so it is always visible. */
  isNameColumn: boolean;
  column: BaseColumn | undefined;
  row: BaseRow | undefined;
  sort: readonly SortKey[];
  width: number;
  readOnly: boolean;
  /** Missing for a moment if another program removed the view. */
  edits?: HeaderEdits;
  onClose: () => void;
  onSort: (sort: readonly SortKey[]) => void;
  onFit: (columnId: string) => void;
  onResize: (columnId: string, width: number) => void;
  onHide: (columnId: string) => void;
  onOpenRow: (row: BaseRow) => void;
  onCopy: (row: BaseRow, column: number) => void;
  onEdit: (position: CellPosition) => void;
}

/** The menu of a column header or of a row. */
export function BaseTableMenu(props: BaseTableMenuProps) {
  const { request, isNameColumn, column, row, sort, width, readOnly, edits, onClose } = props;
  const { t } = useTranslation();
  const position = request?.position;
  const sortKey = sort.find((key) => key.columnId === column?.id);
  const entries: MenuEntry[] = [];
  if (position?.item === HEADER_ITEM && column) {
    const { id } = column;
    const resize = (step: number) => props.onResize(id, width + step);
    entries.push(
      {
        id: "ascending",
        label: t("bases.column.sortAscending"),
        action: () => props.onSort([{ columnId: id, descending: false }]),
        selected: sortKey?.descending === false,
      },
      {
        id: "descending",
        label: t("bases.column.sortDescending"),
        action: () => props.onSort([{ columnId: id, descending: true }]),
        selected: sortKey?.descending === true,
      }
    );
    if (sortKey) {
      entries.push({
        id: "remove",
        label: t("bases.column.removeSort"),
        action: () => props.onSort(sort.filter((key) => key !== sortKey)),
      });
    }
    if (edits) {
      entries.push(
        { id: "rename", label: t("bases.column.rename"), action: edits.onRename, separated: true },
        { id: "summary", label: t("bases.column.summary", { name: edits.summary }), action: edits.onSummary }
      );
    }
    if (!isNameColumn) entries.push({ id: "hide", label: t("bases.column.hide"), action: () => props.onHide(id), separated: !edits });
    if (!isNameColumn && edits) {
      entries.push(
        {
          id: "left",
          label: t("bases.column.moveLeft"),
          action: () => edits.onMove("left"),
          keepOpen: true,
          disabled: !edits.canMoveLeft,
          separated: true,
        },
        {
          id: "right",
          label: t("bases.column.moveRight"),
          action: () => edits.onMove("right"),
          keepOpen: true,
          disabled: !edits.canMoveRight,
        }
      );
    }
    entries.push(
      { id: "fit", label: t("bases.column.fit"), action: () => props.onFit(id), separated: true },
      { id: "wider", label: t("bases.column.wider"), action: () => resize(BASE_TABLE.RESIZE_STEP_PX), keepOpen: true },
      { id: "narrower", label: t("bases.column.narrower"), action: () => resize(-BASE_TABLE.RESIZE_STEP_PX), keepOpen: true }
    );
  } else if (position && column && row) {
    entries.push(
      {
        id: "open",
        label: t(isNoteRow(row) ? "bases.actions.openNote" : "bases.actions.openFile"),
        // In the other columns, this key does not open the note of the row.
        ...(isNameColumn && { shortcut: formatShortcut(BASE_TABLE_SHORTCUTS.OPEN) }),
        action: () => props.onOpenRow(row),
      },
      {
        id: "copy",
        label: t("bases.actions.copyCell"),
        shortcut: formatShortcut(BASE_TABLE_SHORTCUTS.COPY_CELL),
        action: () => props.onCopy(row, position.column),
      }
    );
    if (editRefusal(column, row, row.cells[position.column] ?? null, readOnly) === null) {
      entries.push({
        id: "edit",
        label: t("bases.actions.editCell"),
        shortcut: formatShortcut(BASE_TABLE_SHORTCUTS.EDIT_CELL),
        action: () => props.onEdit(position),
      });
    }
  }
  const isLocked = position?.item === HEADER_ITEM && edits?.isLocked;
  const shownEntries = isLocked ? entries.map((entry) => ({ ...entry, disabled: true })) : entries;
  return <EntryMenu open={request !== null} anchor={request?.anchor} entries={shownEntries} onClose={onClose} />;
}

interface SummaryMenuProps {
  anchor: TableMenuRequest["anchor"] | undefined;
  /** Name of the column. */
  column: string;
  /** The names in the file, and the names for the user. */
  choices: readonly { name: string; label: string }[];
  current: string | null;
  onClose: () => void;
  onChoose: (name: string | null) => void;
}

/** The choices for the summary below a column. */
export function SummaryMenu({ anchor, column, choices, current, onClose, onChoose }: SummaryMenuProps) {
  const { t } = useTranslation();
  const entry = (name: string | null, label: string): MenuEntry => ({
    id: name ?? "",
    label,
    action: () => onChoose(name),
    checked: name === current,
  });
  return (
    <EntryMenu
      open={anchor !== undefined}
      anchor={anchor}
      label={t("bases.viewSettings.chooseSummary", { column })}
      entries={[entry(null, t("bases.viewSettings.noSummary")), ...choices.map(({ name, label }) => entry(name, label))]}
      onClose={onClose}
    />
  );
}

interface CellTypeMenuProps {
  anchor: TableMenuRequest["anchor"] | undefined;
  /** Name of the column. */
  column: string;
  onClose: () => void;
  onChoose: (type: CellType) => void;
}

/** Asks for the type of a new value, because the other notes have no value in this column. */
export function CellTypeMenu({ anchor, column, onClose, onChoose }: CellTypeMenuProps) {
  const { t } = useTranslation();
  const entries = NEW_VALUE_TYPES.map(
    (type): MenuEntry => ({
      id: type,
      label: t(`viewer.properties.types.${type}`),
      action: () => onChoose(type),
    })
  );
  return (
    <EntryMenu
      open={anchor !== undefined}
      anchor={anchor}
      label={t("bases.edit.chooseType", { column })}
      entries={entries}
      onClose={onClose}
    />
  );
}
