import { Divider, ListItemText, Menu, MenuItem } from "@mui/material";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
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
  action: () => void;
  /** The user can select the entry several times. */
  keepOpen?: boolean;
  selected?: boolean;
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
  const scope = useKeyboardShortcutScope(open);
  // The menu returns the focus to the table when it closes. An action can move the focus only after that.
  const pendingAction = useRef<(() => void) | null>(null);
  const run = (action: () => void) => () => {
    pendingAction.current = action;
    onClose();
  };
  return (
    <Menu
      open={open && entries.length > 0}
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
      {entries.flatMap(({ id, label: text, action, keepOpen, selected, separated }) => [
        ...(separated ? [<Divider key={`${id}-separator`} />] : []),
        <MenuItem key={id} selected={selected} onClick={keepOpen ? action : run(action)}>
          <ListItemText primary={text} />
        </MenuItem>,
      ])}
    </Menu>
  );
}

interface BaseTableMenuProps {
  request: TableMenuRequest | null;
  column: BaseColumn | undefined;
  row: BaseRow | undefined;
  sort: readonly SortKey[];
  width: number;
  readOnly: boolean;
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
  const { request, column, row, sort, width, readOnly, onClose } = props;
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
    // The name opens the note, so it is always visible.
    if (position.column > 0) {
      entries.push({ id: "hide", label: t("bases.column.hide"), action: () => props.onHide(id), separated: true });
    }
    entries.push(
      { id: "fit", label: t("bases.column.fit"), action: () => props.onFit(id), separated: true },
      { id: "wider", label: t("bases.column.wider"), action: () => resize(BASE_TABLE.RESIZE_STEP_PX), keepOpen: true },
      { id: "narrower", label: t("bases.column.narrower"), action: () => resize(-BASE_TABLE.RESIZE_STEP_PX), keepOpen: true }
    );
  } else if (position && column && row) {
    entries.push(
      { id: "open", label: t(isNoteRow(row) ? "bases.actions.openNote" : "bases.actions.openFile"), action: () => props.onOpenRow(row) },
      { id: "copy", label: t("bases.actions.copyCell"), action: () => props.onCopy(row, position.column) }
    );
    if (editRefusal(column, row, row.cells[position.column] ?? null, readOnly) === null) {
      entries.push({ id: "edit", label: t("bases.actions.editCell"), action: () => props.onEdit(position) });
    }
  }
  return <EntryMenu open={request !== null} anchor={request?.anchor} entries={entries} onClose={onClose} />;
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
