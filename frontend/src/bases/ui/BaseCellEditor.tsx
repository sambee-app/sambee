import CheckIcon from "@mui/icons-material/Check";
import { Autocomplete, Box, createFilterOptions, InputBase, type InputBaseProps, Typography } from "@mui/material";
import { type KeyboardEvent, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CompactBadge } from "../../components/CompactBadge";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { folderOfFile, isSameFileName, type LinkValue } from "../links";
import type { BaseColumn } from "../protocol";
import { type CellType, type CellValue, cellValuesEqual } from "../values";
import { BASE_TABLE } from "./tableConstants";
import type { CellSuggestions } from "./tableModel";

/** Where the current cell goes after saving. */
export type AfterEdit = "stay" | "next";

export interface BaseCellEditorProps {
  column: BaseColumn;
  value: CellValue;
  suggestions: CellSuggestions;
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
    default:
      return null;
  }
}

interface EditorFieldProps {
  label: string;
  initial: CellValue;
  onKeyDown: (event: KeyboardEvent, commit: (after: AfterEdit) => void, canCommitWithEnter?: boolean) => void;
  onCommit: (value: CellValue, after: AfterEdit) => void;
}

/** MUI reads this property to skip its own handling of a key. */
const skipMuiKeyHandling = (event: KeyboardEvent) => Object.assign(event, { defaultMuiPrevented: true });

/** The active suggestion is the one that the arrow keys or the mouse chose. The current value does not count. */
function hasChosenSuggestion({ target }: KeyboardEvent): boolean {
  const activeId = target instanceof HTMLElement ? target.getAttribute("aria-activedescendant") : null;
  return Boolean(activeId) && document.getElementById(activeId ?? "")?.getAttribute("aria-selected") !== "true";
}

const suggestionPopupProps = {
  popper: {
    container: viewerFullscreenContainer,
    placement: "bottom-start",
    style: { minWidth: BASE_TABLE.SUGGESTIONS_MIN_WIDTH_PX },
  },
} as const;

interface Suggestion {
  key: string;
  text: string;
  detail?: string;
  value: CellValue;
}

const filterSuggestions = createFilterOptions<Suggestion>({ limit: BASE_TABLE.MAX_SUGGESTIONS });
const filterItems = createFilterOptions<string>({ limit: BASE_TABLE.MAX_SUGGESTIONS });

interface SuggestionFieldProps extends EditorFieldProps {
  suggestions: readonly Suggestion[];
  /** Must return the same value as the suggestion with this text, if there is one. */
  parse: (text: string) => CellValue;
  /** Explains a typed text that has no suggestion. */
  describeUnknown?: (value: CellValue) => Suggestion | null;
}

/** A text field with a list. The list marks the current value. As soon as the user types, no suggestion is active. */
function SuggestionField({ label, initial, suggestions, parse, describeUnknown, onKeyDown, onCommit }: SuggestionFieldProps) {
  const [initialText] = useState(() => toInputText(initial));
  const [text, setText] = useState(initialText);
  const unchanged = text === initialText;
  const current = suggestions.find(({ value }) => cellValuesEqual(value, initial));
  // The text does not contain everything, for example not the target of a link. Without a change, keep the exact value.
  const commit = (after: AfterEdit) => onCommit(unchanged ? initial : parse(text), after);
  return (
    <Autocomplete
      freeSolo
      openOnFocus
      disableClearable
      options={suggestions}
      getOptionLabel={(option) => (typeof option === "string" ? option : option.text)}
      getOptionKey={(option) => (typeof option === "string" ? option : option.key)}
      isOptionEqualToValue={(option, value) => typeof value !== "string" && option.key === value.key}
      filterOptions={(options, state) => {
        if (!unchanged) {
          const unknown = describeUnknown?.(parse(text));
          const matches = filterSuggestions(options, state);
          return unknown ? [...matches, unknown] : matches;
        }
        // Before the user types, show all values, not only the values that match the current text.
        const first = options.slice(0, BASE_TABLE.MAX_SUGGESTIONS);
        return !current || first.includes(current) ? first : [current, ...first];
      }}
      // After a change, the old value is not the current one. Otherwise, MUI highlights it while the user types.
      value={(unchanged && current) || ""}
      inputValue={text}
      onInputChange={(_event, next, reason) => {
        if (reason === "input") setText(next);
      }}
      onChange={(_event, next) => (typeof next === "string" ? commit("stay") : onCommit(next.value, "stay"))}
      // MUI does not report a change if the user selects the current value again.
      onClose={(_event, reason) => {
        if (reason === "selectOption") commit("stay");
      }}
      onKeyDown={(event) => onKeyDown(event, commit, !hasChosenSuggestion(event))}
      slotProps={suggestionPopupProps}
      renderOption={({ key, ...optionProps }, option, { selected }) => (
        <li key={key} {...optionProps}>
          <Box component="span" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
            {option.text}
            {option.detail && (
              <Typography component="span" variant="caption" sx={{ display: "block", color: "text.secondary" }}>
                {option.detail}
              </Typography>
            )}
          </Box>
          {selected && <CheckIcon fontSize="small" sx={{ ml: 1, flexShrink: 0 }} />}
        </li>
      )}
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

function TextField({ texts, ...props }: EditorFieldProps & { texts: readonly string[] }) {
  const [suggestions] = useState(() => texts.map((text): Suggestion => ({ key: text, text, value: { type: "text", value: text } })));
  return <SuggestionField {...props} suggestions={suggestions} parse={(text) => fromInputText("text", text)} />;
}

function createLinkSuggestions(links: readonly LinkValue[], initial: CellValue): Suggestion[] {
  const names = new Map<string, number>();
  for (const { text } of links) names.set(text, (names.get(text) ?? 0) + 1);
  const currentTarget = initial?.type === "link" ? initial.target : null;
  return links.map((link) => {
    const target = link.target ?? "";
    return {
      key: target,
      text: link.text,
      detail: (names.get(link.text) ?? 0) > 1 ? folderOfFile(target) : undefined,
      // The current link can have an alias. If the user selects the same file again, keep it.
      value: target === currentTarget ? initial : link,
    };
  });
}

function LinkField({ links, ...props }: EditorFieldProps & { links: readonly LinkValue[] }) {
  const { t } = useTranslation();
  const [suggestions] = useState(() => createLinkSuggestions(links, props.initial));
  const parse = (text: string): CellValue => {
    const name = text.trim();
    if (!name) return null;
    return suggestions.find((suggestion) => isSameFileName(suggestion.text, name))?.value ?? { type: "link", text: name, target: null };
  };
  const describeUnknown = (value: CellValue): Suggestion | null =>
    value?.type === "link" && value.target === null ? { key: "", text: value.text, detail: t("bases.edit.noNote"), value } : null;
  return <SuggestionField {...props} suggestions={suggestions} parse={parse} describeUnknown={describeUnknown} />;
}

function ListField({
  type,
  label,
  initial,
  texts,
  onKeyDown,
  onCommit,
}: EditorFieldProps & { type: "list" | "tags"; texts: readonly string[] }) {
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
      filterOptions={filterItems}
      options={texts}
      value={[...items]}
      inputValue={text}
      onInputChange={(_event, next) => setText(next)}
      onChange={(_event, next) => setItems([...new Set(next.map((item) => item.trim()).filter(Boolean))])}
      // Enter adds the text or the active suggestion. If there is nothing to add, it saves.
      onKeyDown={(event) => onKeyDown(event, commit, text.trim() === "" && !hasChosenSuggestion(event))}
      slotProps={suggestionPopupProps}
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

interface PlainFieldProps extends EditorFieldProps {
  type: CellType;
  /** Explains a text that is not a complete value of this type. */
  invalidMessage: string;
  onCancel: () => void;
}

/** A number, a date, or a date with a time. */
function PlainField({ type, label, invalidMessage, initial, onKeyDown, onCommit, onCancel }: PlainFieldProps) {
  const [initialText] = useState(() => toInputText(initial));
  const [text, setText] = useState(initialText);
  const [refused, setRefused] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const messageId = useId();
  // For an incomplete date or a wrong number, the browser reports an empty text, as if the user cleared the field.
  const isInvalid = () => input.current?.validity.badInput === true;
  const save = (after: AfterEdit) => onCommit(text === initialText ? initial : fromInputText(type, text), after);
  return (
    <>
      <InputBase
        autoFocus
        fullWidth
        inputRef={input}
        type={INPUT_TYPES[type] ?? "text"}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setRefused(false);
        }}
        // Without a complete value, the stored value stays.
        onBlur={() => (isInvalid() ? onCancel() : save("stay"))}
        onKeyDown={(event) => onKeyDown(event, (after) => (isInvalid() ? setRefused(true) : save(after)))}
        inputProps={{
          "aria-label": label,
          "aria-invalid": refused || undefined,
          "aria-describedby": refused ? messageId : undefined,
          step: type === "number" ? "any" : undefined,
        }}
      />
      {refused && (
        <Typography
          id={messageId}
          role="alert"
          variant="caption"
          sx={{
            display: "block",
            width: "max-content",
            maxWidth: BASE_TABLE.SUGGESTIONS_MIN_WIDTH_PX,
            px: `${BASE_TABLE.CELL_PADDING_PX}px`,
            pb: 0.5,
            color: "error.main",
            whiteSpace: "normal",
          }}
        >
          {invalidMessage}
        </Typography>
      )}
    </>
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

  switch (type) {
    case "list":
    case "tags":
      return <ListField {...field} type={type} texts={suggestions.texts} />;
    case "text":
      return <TextField {...field} texts={suggestions.texts} />;
    case "link":
      return <LinkField {...field} links={suggestions.links} />;
    default:
      return (
        <PlainField
          {...field}
          type={type}
          invalidMessage={t(type === "number" ? "bases.edit.invalidNumber" : "bases.edit.invalidDate", { column: column.label })}
          onCancel={() => finish(onCancel)}
        />
      );
  }
}
