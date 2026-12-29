import { Autocomplete, createFilterOptions, InputBase, type InputBaseProps } from "@mui/material";
import { type KeyboardEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CompactBadge } from "../../components/CompactBadge";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import type { BaseColumn } from "../protocol";
import type { CellType, CellValue } from "../values";

/** Where the current cell goes after saving. */
export type AfterEdit = "stay" | "next";

export interface BaseCellEditorProps {
  column: BaseColumn;
  value: CellValue;
  suggestions: readonly string[];
  onCommit: (value: CellValue, after: AfterEdit) => void;
  onCancel: () => void;
}

const INPUT_TYPES: Partial<Record<CellType, InputBaseProps["type"]>> = {
  number: "number",
  date: "date",
  datetime: "datetime-local",
};

/** The type comes from the current value. An empty cell uses the most frequent type of the column. */
export function editedType(column: BaseColumn, value: CellValue): CellType {
  return value === null || value.type === "error" ? column.type : value.type;
}

/** The opposite value of a checkbox, or `null` if the cell needs an editor. */
export function toggledCheckbox(column: BaseColumn, value: CellValue): CellValue {
  if (editedType(column, value) !== "checkbox") return null;
  return { type: "checkbox", value: !(value?.type === "checkbox" && value.value) };
}

function toInputText(value: CellValue): string {
  if (value === null || value.type === "error" || value.type === "list" || value.type === "tags" || value.type === "checkbox") return "";
  return value.type === "link" ? value.text : String(value.value);
}

function fromInputText(type: CellType, text: string): CellValue {
  if (text.trim() === "") return null;
  switch (type) {
    case "number": {
      const number = Number(text);
      return Number.isFinite(number) ? { type, value: number } : null;
    }
    case "date":
    case "datetime":
    case "text":
      return { type, value: text };
    case "link":
      return { type, text, target: null };
    default:
      return null;
  }
}

interface EditorFieldProps {
  label: string;
  initial: CellValue;
  suggestions: readonly string[];
  onKeyDown: (event: KeyboardEvent, commit: (after: AfterEdit) => void, canCommitWithEnter?: boolean) => void;
  onCommit: (value: CellValue, after: AfterEdit) => void;
}

/** MUI reads this property to skip its own handling of a key. */
const skipMuiKeyHandling = (event: KeyboardEvent) => Object.assign(event, { defaultMuiPrevented: true });

const hasActiveSuggestion = (event: KeyboardEvent) =>
  event.target instanceof HTMLElement && Boolean(event.target.getAttribute("aria-activedescendant"));

const filterSuggestions = createFilterOptions<string>();

const suggestionPopperProps = { popper: { container: viewerFullscreenContainer, placement: "bottom-start" } } as const;

function TextField({ label, initial, suggestions, onKeyDown, onCommit }: EditorFieldProps) {
  const [initialText] = useState(() => toInputText(initial));
  const [text, setText] = useState(initialText);
  const commit = (after: AfterEdit, input = text) => onCommit(fromInputText("text", input), after);
  return (
    <Autocomplete
      freeSolo
      openOnFocus
      disableClearable
      options={suggestions}
      // Before the user types, show all values of the column, not only the values that match the current text.
      filterOptions={(options, state) => (text === initialText ? options : filterSuggestions(options, state))}
      // The current text is not a selected option. Otherwise, MUI highlights it, and Enter does not save the typed text.
      value=""
      inputValue={text}
      onInputChange={(_event, next, reason) => {
        if (reason === "input") setText(next);
      }}
      onChange={(_event, next) => commit("stay", next)}
      onKeyDown={(event) => onKeyDown(event, commit, !hasActiveSuggestion(event))}
      slotProps={suggestionPopperProps}
      renderInput={({ slotProps }) => (
        <InputBase
          {...slotProps.input}
          autoFocus
          fullWidth
          onBlur={() => commit("stay")}
          // The user usually chooses another value or types a new one.
          onFocus={(event) => event.target.select()}
          inputProps={{ ...slotProps.htmlInput, "aria-label": label }}
        />
      )}
    />
  );
}

function ListField({ type, label, initial, suggestions, onKeyDown, onCommit }: EditorFieldProps & { type: "list" | "tags" }) {
  const [items, setItems] = useState<readonly string[]>(() => (initial?.type === "list" || initial?.type === "tags" ? initial.items : []));
  const [text, setText] = useState("");
  const commit = (after: AfterEdit) => {
    const added = text.trim();
    const next = added && !items.includes(added) ? [...items, added] : items;
    onCommit(next.length > 0 ? { type, items: next } : null, after);
  };
  return (
    <Autocomplete
      multiple
      freeSolo
      openOnFocus
      disableClearable
      filterSelectedOptions
      options={suggestions}
      value={[...items]}
      inputValue={text}
      onInputChange={(_event, next) => setText(next)}
      onChange={(_event, next) => setItems([...new Set(next.map((item) => item.trim()).filter(Boolean))])}
      // Enter adds the text or the active suggestion. If there is nothing to add, it saves.
      onKeyDown={(event) => onKeyDown(event, commit, text.trim() === "" && !hasActiveSuggestion(event))}
      slotProps={suggestionPopperProps}
      renderValue={(selected, getItemProps) =>
        selected.map((item, index) => {
          const { key, ...itemProps } = getItemProps({ index });
          return <CompactBadge key={key} size="small" variant="outlined" label={item} {...itemProps} />;
        })
      }
      renderInput={({ slotProps }) => (
        <InputBase
          {...slotProps.input}
          autoFocus
          fullWidth
          onBlur={() => commit("stay")}
          inputProps={{ ...slotProps.htmlInput, "aria-label": label }}
        />
      )}
    />
  );
}

function PlainField({ type, label, initial, onKeyDown, onCommit }: EditorFieldProps & { type: CellType }) {
  const [text, setText] = useState(() => toInputText(initial));
  const commit = (after: AfterEdit) => onCommit(fromInputText(type, text), after);
  return (
    <InputBase
      autoFocus
      fullWidth
      type={INPUT_TYPES[type] ?? "text"}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => commit("stay")}
      onKeyDown={(event) => onKeyDown(event, commit)}
      inputProps={{ "aria-label": label, step: type === "number" ? "any" : undefined }}
    />
  );
}

export function BaseCellEditor({ column, value, suggestions, onCommit, onCancel }: BaseCellEditorProps) {
  const { t } = useTranslation();
  const type = editedType(column, value);
  // Saving moves the focus back to the table. The blur event of the input must not save again.
  const finished = useRef(false);
  const finish = (action: () => void) => {
    if (finished.current) return;
    finished.current = true;
    action();
  };

  const field: EditorFieldProps = {
    label: t("bases.edit.label", { column: column.label }),
    initial: value,
    suggestions,
    onCommit: (next, after) => finish(() => onCommit(next, after)),
    onKeyDown: (event, commit, canCommitWithEnter = true) => {
      event.stopPropagation();
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") finish(onCancel);
      else if (event.key === "Tab") commit("next");
      else if (event.key === "Enter" && canCommitWithEnter) commit("stay");
      else return;
      event.preventDefault();
      skipMuiKeyHandling(event);
    },
  };

  if (type === "list" || type === "tags") return <ListField {...field} type={type} />;
  return type === "text" ? <TextField {...field} /> : <PlainField {...field} type={type} />;
}
