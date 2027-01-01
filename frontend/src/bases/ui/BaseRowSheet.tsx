import { ChevronRight } from "@mui/icons-material";
import { Box, Button, Drawer, IconButton, Typography } from "@mui/material";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import { type BaseColumn, type BaseRow, cellKey, isNoteRow } from "../protocol";
import type { CellFormatter, CellType, CellValue } from "../values";
import { BaseCellEditor } from "./BaseCellEditor";
import type { BaseTableProps, TableMenuRequest } from "./BaseTable";
import { CellTypeMenu } from "./BaseTableMenu";
import { cellText, describeRefusal, errorDetails } from "./baseText";
import { type CellSuggestions, cellSuggestions, type EditRefusal, editedType, editRefusal, toggledCheckbox } from "./tableModel";

interface BaseRowSheetProps
  extends Pick<BaseTableProps, "rows" | "columns" | "failedCells" | "readOnly" | "tags" | "findFiles" | "onEdit"> {
  row: BaseRow | null;
  format: CellFormatter;
  /** Opens the note, or another file that a cell links to. */
  onOpenFile: (path: string) => void;
  onClose: () => void;
}

interface SheetEditing {
  column: number;
  type: CellType;
  /** The value at the start. The row can get a new one during the edit. */
  value: CellValue;
  suggestions: CellSuggestions;
}

/** These reasons apply to all cells of the row. */
const isRowRefusal = ({ kind }: EditRefusal): boolean => kind === "row" || kind === "connection";

/** All properties of a note, for screens that are too narrow for the complete table. */
export function BaseRowSheet(props: BaseRowSheetProps) {
  const { row, rows, columns, failedCells, readOnly, tags, findFiles, format, onClose, onOpenFile, onEdit } = props;
  const { t, i18n } = useTranslation();
  const [editing, setEditing] = useState<SheetEditing | null>(null);
  const [typeMenu, setTypeMenu] = useState<{ column: number; anchor: TableMenuRequest["anchor"] } | null>(null);
  const isOpen = row !== null;
  const scope = useKeyboardShortcutScope(isOpen);
  // The sheet can also close because its row is gone or a file opens. The next row must not start with an old editor.
  useEffect(() => {
    if (isOpen) return;
    setEditing(null);
    setTypeMenu(null);
  }, [isOpen]);
  // Keep the content while the sheet closes.
  const shown = useRef<BaseRow | null>(null);
  if (row) shown.current = row;
  const current = shown.current;
  const name = format(current?.cells[0] ?? null);

  const displayText = (value: CellValue) =>
    value?.type === "error" ? errorDetails(t, value) : cellText(t, format, value) || t("bases.cell.empty");
  const refusalOf = (column: BaseColumn, value: CellValue) => (current ? editRefusal(column, current, value, readOnly) : null);
  const [rowRefusal] = columns.flatMap((column, index) => {
    const refusal = refusalOf(column, current?.cells[index] ?? null);
    return refusal && isRowRefusal(refusal) ? { refusal, column } : [];
  });

  const startEditing = (index: number, chosenType: CellType | null, anchor: TableMenuRequest["anchor"]) => {
    const column = columns[index];
    if (!current || !column) return;
    const value = current.cells[index] ?? null;
    const type = chosenType ?? editedType(column, index, value, rows);
    if (type === null) setTypeMenu({ column: index, anchor });
    else if (type === "checkbox") onEdit(current, index, toggledCheckbox(value), value);
    else {
      const search = (text: string) => findFiles(current.id, text);
      setEditing({ column: index, type, value, suggestions: cellSuggestions(rows, index, type, { tags, findFiles: search }) });
    }
  };

  return (
    <Drawer
      anchor="bottom"
      open={isOpen}
      onClose={onClose}
      dir={i18n.dir()}
      // The viewer around the table is a dialog, which is normally above a drawer.
      sx={{ zIndex: ({ zIndex }) => zIndex.modal }}
      slotProps={{
        paper: {
          "aria-label": name,
          ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope },
          sx: { maxHeight: "85dvh", borderStartStartRadius: 12, borderStartEndRadius: 12, pb: "env(safe-area-inset-bottom, 0px)" },
        },
      }}
    >
      <Box sx={{ p: 2, borderBottom: 1, borderColor: "divider" }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 2 }}>
          <Typography component="h2" sx={{ flex: 1, minWidth: 0, fontSize: 18, fontWeight: 600, overflowWrap: "anywhere" }}>
            {name}
          </Typography>
          <Button
            variant="contained"
            onClick={() => current && onOpenFile(current.id)}
            sx={{ minHeight: TOUCH_TARGET_MIN_SIZE_PX, flexShrink: 0 }}
          >
            {t(current && !isNoteRow(current) ? "bases.actions.openFile" : "bases.actions.openNote")}
          </Button>
        </Box>
        {current && rowRefusal && (
          <Typography variant="body2" sx={{ mt: 1, color: "text.secondary", overflowWrap: "anywhere" }}>
            {describeRefusal(t, rowRefusal.refusal, rowRefusal.column, current)}
          </Typography>
        )}
      </Box>
      <Box component="dl" sx={{ m: 0, overflowY: "auto", overscrollBehavior: "contain" }}>
        {current &&
          columns.map((column, index) => {
            if (index === 0) return null;
            const value = current.cells[index] ?? null;
            const refusal = refusalOf(column, value);
            const failed = failedCells.has(cellKey(current.id, column.id));
            const text = displayText(value);
            const target = value?.type === "link" ? value.target : null;
            return (
              <Box key={column.id} sx={{ px: 2, borderBottom: 1, borderColor: "divider" }}>
                <Typography component="dt" sx={{ pt: 1, fontSize: 13, color: "text.secondary" }}>
                  {column.label}
                </Typography>
                <Box component="dd" sx={{ m: 0, minHeight: TOUCH_TARGET_MIN_SIZE_PX, display: "flex", alignItems: "center" }}>
                  {editing?.column === index ? (
                    <Box sx={{ width: "100%", "& .MuiInputBase-root": { fontSize: 16, flexWrap: "wrap", gap: 0.5, py: 1 } }}>
                      <BaseCellEditor
                        column={column.label}
                        type={editing.type}
                        value={editing.value}
                        suggestions={editing.suggestions}
                        onCancel={() => setEditing(null)}
                        onCommit={(next) => {
                          setEditing(null);
                          onEdit(current, index, next, editing.value);
                        }}
                      />
                    </Box>
                  ) : refusal ? (
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography
                        sx={{ fontSize: 16, color: value?.type === "error" ? "error.main" : undefined, overflowWrap: "anywhere" }}
                      >
                        {text}
                      </Typography>
                      {refusal.kind === "value" && (
                        <Typography variant="body2" sx={{ pb: 1, color: "text.secondary" }}>
                          {describeRefusal(t, refusal, column, current)}
                        </Typography>
                      )}
                    </Box>
                  ) : (
                    <Button
                      fullWidth
                      onClick={({ currentTarget }) => {
                        const { left, bottom } = currentTarget.getBoundingClientRect();
                        startEditing(index, null, { left, top: bottom });
                      }}
                      aria-label={[
                        `${t("bases.edit.label", { column: column.label })}: ${text}`,
                        failed && t("bases.edit.notSaved", { column: column.label }),
                      ]
                        .filter(Boolean)
                        .join(". ")}
                      sx={{
                        minHeight: TOUCH_TARGET_MIN_SIZE_PX,
                        justifyContent: "flex-start",
                        textAlign: "start",
                        textTransform: "none",
                        fontSize: 16,
                        fontWeight: 400,
                        color: value === null ? "text.secondary" : "text.primary",
                        mx: -1,
                        px: 1,
                        overflowWrap: "anywhere",
                        ...(failed && { outline: "2px dashed", outlineColor: "error.main", outlineOffset: -2 }),
                      }}
                    >
                      {text}
                    </Button>
                  )}
                  {target !== null && editing?.column !== index && (
                    <IconButton
                      onClick={() => onOpenFile(target)}
                      aria-label={t("bases.actions.openLink", { name: text })}
                      sx={{ minWidth: TOUCH_TARGET_MIN_SIZE_PX, minHeight: TOUCH_TARGET_MIN_SIZE_PX }}
                    >
                      <ChevronRight />
                    </IconButton>
                  )}
                </Box>
              </Box>
            );
          })}
      </Box>
      <CellTypeMenu
        anchor={typeMenu?.anchor}
        column={columns[typeMenu?.column ?? -1]?.label ?? ""}
        onClose={() => setTypeMenu(null)}
        onChoose={(type) => typeMenu && startEditing(typeMenu.column, type, typeMenu.anchor)}
      />
    </Drawer>
  );
}
