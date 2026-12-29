import { Box, Button, Drawer, Typography } from "@mui/material";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE, useKeyboardShortcutScope } from "../../hooks/useKeyboardShortcuts";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import { type BaseColumn, type BaseRow, cellKey } from "../protocol";
import type { CellFormatter, CellValue } from "../values";
import { BaseCellEditor, editedType, toggledCheckbox } from "./BaseCellEditor";
import { isEditableColumn } from "./BaseTable";
import { cellSuggestions } from "./tableModel";

interface BaseRowSheetProps {
  row: BaseRow | null;
  rows: readonly BaseRow[];
  columns: readonly BaseColumn[];
  failedCells: ReadonlyMap<string, unknown>;
  format: CellFormatter;
  onClose: () => void;
  onOpenRow: (row: BaseRow) => void;
  onEdit: (row: BaseRow, column: number, value: CellValue) => void;
}

/** All properties of a note, for screens that are too narrow for the complete table. */
export function BaseRowSheet({ row, rows, columns, failedCells, format, onClose, onOpenRow, onEdit }: BaseRowSheetProps) {
  const { t, i18n } = useTranslation();
  const [editing, setEditing] = useState<number | null>(null);
  const scope = useKeyboardShortcutScope(row !== null);
  // Keep the content while the sheet closes.
  const shown = useRef<BaseRow | null>(null);
  if (row) shown.current = row;
  const current = shown.current;
  const close = () => {
    setEditing(null);
    onClose();
  };
  const name = current?.cells[0] ?? null;

  const displayText = (value: CellValue) => {
    if (value?.type === "checkbox") return t(value.value ? "bases.cell.checked" : "bases.cell.unchecked");
    if (value?.type === "error") return t("bases.cell.errorDetails", { formula: value.formula, message: value.message });
    return format(value) || t("bases.cell.empty");
  };

  return (
    <Drawer
      anchor="bottom"
      open={row !== null}
      onClose={close}
      dir={i18n.dir()}
      slotProps={{
        paper: {
          "aria-label": format(name),
          ...{ [KEYBOARD_SHORTCUT_SCOPE_ATTRIBUTE]: scope },
          sx: { maxHeight: "85dvh", borderStartStartRadius: 12, borderStartEndRadius: 12, pb: "env(safe-area-inset-bottom, 0px)" },
        },
      }}
    >
      <Box sx={{ display: "flex", alignItems: "center", gap: 2, p: 2, borderBottom: 1, borderColor: "divider" }}>
        <Typography component="h2" sx={{ flex: 1, minWidth: 0, fontSize: 18, fontWeight: 600, overflowWrap: "anywhere" }}>
          {format(name)}
        </Typography>
        <Button
          variant="contained"
          onClick={() => current && onOpenRow(current)}
          sx={{ minHeight: TOUCH_TARGET_MIN_SIZE_PX, flexShrink: 0 }}
        >
          {t("bases.actions.openNote")}
        </Button>
      </Box>
      <Box component="dl" sx={{ m: 0, overflowY: "auto", overscrollBehavior: "contain" }}>
        {current &&
          columns.map((column, index) => {
            if (index === 0) return null;
            const value = current.cells[index] ?? null;
            const editable = isEditableColumn(column);
            const failed = failedCells.has(cellKey(current.id, column.id));
            const text = displayText(value);
            const startEdit = () => {
              const toggled = toggledCheckbox(column, value);
              if (toggled) onEdit(current, index, toggled);
              else setEditing(index);
            };
            return (
              <Box key={column.id} sx={{ px: 2, borderBottom: 1, borderColor: "divider" }}>
                <Typography component="dt" sx={{ pt: 1, fontSize: 13, color: "text.secondary" }}>
                  {column.label}
                </Typography>
                <Box component="dd" sx={{ m: 0, minHeight: TOUCH_TARGET_MIN_SIZE_PX, display: "flex", alignItems: "center" }}>
                  {editing === index ? (
                    <Box sx={{ width: "100%", "& .MuiInputBase-root": { fontSize: 16, flexWrap: "wrap", gap: 0.5, py: 1 } }}>
                      <BaseCellEditor
                        column={column}
                        value={value}
                        suggestions={cellSuggestions(rows, index, editedType(column, value))}
                        onCancel={() => setEditing(null)}
                        onCommit={(next) => {
                          setEditing(null);
                          onEdit(current, index, next);
                        }}
                      />
                    </Box>
                  ) : editable ? (
                    <Button
                      fullWidth
                      onClick={startEdit}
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
                        color: format(value) || value?.type === "checkbox" ? "text.primary" : "text.secondary",
                        mx: -1,
                        px: 1,
                        overflowWrap: "anywhere",
                        ...(failed && { outline: "2px dashed", outlineColor: "error.main", outlineOffset: -2 }),
                      }}
                    >
                      {text}
                    </Button>
                  ) : (
                    <Typography sx={{ fontSize: 16, color: value?.type === "error" ? "error.main" : undefined, overflowWrap: "anywhere" }}>
                      {text}
                    </Typography>
                  )}
                </Box>
              </Box>
            );
          })}
      </Box>
    </Drawer>
  );
}
