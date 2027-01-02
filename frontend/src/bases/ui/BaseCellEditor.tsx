import CheckIcon from "@mui/icons-material/Check";
import { Autocomplete, Box, createFilterOptions, InputBase, type InputBaseProps, Typography } from "@mui/material";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CompactBadge } from "../../components/CompactBadge";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { folderOfFile, isSameFileName, type LinkValue } from "../links";
import { normalizeTag, tagKey } from "../notes/tags";
import { type TagCount, toKnownSpelling } from "../tagSuggestions";
import { type CellType, type CellValue, cellValuesEqual, listItemText } from "../values";
import { type Choice, endsFirstPart } from "./choiceOrder";
import { createTagOptions, TagOptionContent } from "./TagField";
import { BASE_TABLE } from "./tableConstants";
import type { CellSuggestions, FindFiles } from "./tableModel";
import { tagError } from "./tagError";

/** Where the current cell goes after saving. */
export type AfterEdit = "stay" | "next";

export interface BaseCellEditorProps {
  /** Name of the column. */
  column: string;
  type: CellType;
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

/** The same line as for the prop `divider` of a menu item. */
const PART_END_SX = { borderBottom: 1, borderColor: "divider", backgroundClip: "padding-box" } as const;

const suggestionPopupProps = {
  popper: {
    container: viewerFullscreenContainer,
    placement: "bottom-start",
    style: { minWidth: BASE_TABLE.SUGGESTIONS_MIN_WIDTH_PX },
  },
} as const;

interface Suggestion extends Choice {
  key: string;
  text: string;
  detail?: string;
  value: CellValue;
}

/** Finds the suggestions that contain the entered text. The ones that start with it come first, as for tags. */
function createSuggestionFilter<Item>(textOf: (item: Item) => string) {
  const shared = { limit: BASE_TABLE.MAX_SUGGESTIONS, stringify: textOf };
  const findAtStart = createFilterOptions<Item>({ ...shared, matchFrom: "start" });
  const findAnywhere = createFilterOptions<Item>(shared);
  return (items: readonly Item[], inputValue: string): Item[] => {
    const state = { inputValue, getOptionLabel: textOf };
    return [...new Set([...findAtStart([...items], state), ...findAnywhere([...items], state)])].slice(0, BASE_TABLE.MAX_SUGGESTIONS);
  };
}

const filterSuggestions = createSuggestionFilter<Suggestion>(({ text }) => text);
const filterItems = createSuggestionFilter<string>(listItemText);

/** Shows below a field why its text is not possible. */
function FieldMessage({ id, children }: { id: string; children: string }) {
  return (
    <Typography
      id={id}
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
      {children}
    </Typography>
  );
}

interface SuggestionFieldProps extends EditorFieldProps {
  /** Before the user types, `text` is `null`. Then the list contains all values, not only those that match the current text. */
  suggest: (text: string | null) => readonly Suggestion[];
  /** Must return the same value as the suggestion with this text, if there is one. */
  parse: (text: string) => CellValue;
  onTextChange?: (text: string) => void;
}

/** A text field with a list. The list marks the current value. As soon as the user types, no suggestion is active. */
function SuggestionField({ label, initial, suggest, parse, onTextChange, onKeyDown, onCommit }: SuggestionFieldProps) {
  const [initialText] = useState(() => toInputText(initial));
  const [text, setText] = useState(initialText);
  const unchanged = text === initialText;
  const suggestions = suggest(unchanged ? null : text);
  const current = suggestions.find(({ value }) => cellValuesEqual(value, initial));
  // The list always contains the current value, so that the arrow keys can start there.
  const shown = suggestions.filter((suggestion, index) => index < BASE_TABLE.MAX_SUGGESTIONS || (unchanged && suggestion === current));
  // The text does not contain everything, for example not the target of a link. Without a change, keep the exact value.
  const commit = (after: AfterEdit) => onCommit(unchanged ? initial : parse(text), after);
  return (
    <Autocomplete
      freeSolo
      openOnFocus
      disableClearable
      options={shown}
      filterOptions={(options) => options}
      getOptionLabel={(option) => (typeof option === "string" ? option : option.text)}
      getOptionKey={(option) => (typeof option === "string" ? option : option.key)}
      isOptionEqualToValue={(option, value) => typeof value !== "string" && option.key === value.key}
      // After a change, the old value is not the current one. Otherwise, MUI highlights it while the user types.
      value={(unchanged && current) || ""}
      inputValue={text}
      onInputChange={(_event, next, reason) => {
        if (reason !== "input") return;
        setText(next);
        onTextChange?.(next);
      }}
      onChange={(_event, next) => (typeof next === "string" ? commit("stay") : onCommit(next.value, "stay"))}
      // MUI does not report a change if the user selects the current value again.
      onClose={(_event, reason) => {
        if (reason === "selectOption") commit("stay");
      }}
      onKeyDown={(event) => onKeyDown(event, commit, !hasChosenSuggestion(event))}
      slotProps={suggestionPopupProps}
      renderOption={({ key, ...optionProps }, option, { selected, index }) => (
        <Box component="li" key={key} {...optionProps} sx={endsFirstPart(shown, index) ? PART_END_SX : undefined}>
          <Box component="span" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
            {option.text}
            {option.detail && (
              <Typography component="span" variant="caption" sx={{ display: "block", color: "text.secondary" }}>
                {option.detail}
              </Typography>
            )}
          </Box>
          {selected && <CheckIcon fontSize="small" sx={{ ml: 1, flexShrink: 0 }} />}
        </Box>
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
  return (
    <SuggestionField
      {...props}
      suggest={(text) => (text === null ? suggestions : filterSuggestions(suggestions, text))}
      parse={(text) => fromInputText("text", text)}
    />
  );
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

/** The result belongs to `text`. While the next search runs, the last result stays. */
interface FoundFiles {
  text: string | null;
  files: readonly LinkValue[];
}

function useFoundFiles(findFiles: FindFiles, text: string): FoundFiles {
  const [found, setFound] = useState<FoundFiles>({ text: null, files: [] });
  useEffect(() => {
    let outdated = false;
    void findFiles(text).then((files) => {
      if (!outdated) setFound({ text, files });
    });
    return () => {
      outdated = true;
    };
  }, [findFiles, text]);
  return found;
}

function LinkField({ links, findFiles, ...props }: EditorFieldProps & Pick<CellSuggestions, "links" | "findFiles">) {
  const { t } = useTranslation();
  const { initial } = props;
  const [search, setSearch] = useState("");
  const found = useFoundFiles(findFiles, search);
  const isCurrent = found.text === search;
  const { used, other } = useMemo(() => {
    const known = new Set(links.map(({ target }) => target));
    const all = createLinkSuggestions([...links, ...found.files.filter(({ target }) => !known.has(target))], initial);
    return {
      used: all.slice(0, links.length),
      other: all.slice(links.length).map((suggestion): Suggestion => ({ ...suggestion, isOther: true })),
    };
  }, [links, found.files, initial]);

  const suggest = (text: string | null): readonly Suggestion[] => {
    if (text === null) return [...used, ...other];
    // The search also finds a part of a path, which is not in the name.
    const matches = [...filterSuggestions(used, text), ...(isCurrent ? other : filterSuggestions(other, text))];
    const name = text.trim();
    const isUnknown = name !== "" && isCurrent && !matches.some((match) => isSameFileName(match.text, name));
    const unknown: Suggestion = {
      key: "",
      text: name,
      detail: t("bases.edit.noNote"),
      value: { type: "link", text: name, target: null },
      isOther: true,
    };
    return isUnknown ? [...matches, unknown] : matches;
  };
  const parse = (text: string): CellValue => {
    const name = text.trim();
    if (!name) return null;
    const known = [...used, ...other].find((suggestion) => isSameFileName(suggestion.text, name));
    return known?.value ?? { type: "link", text: name, target: null };
  };
  return <SuggestionField {...props} suggest={suggest} parse={parse} onTextChange={setSearch} />;
}

interface ItemsFieldProps extends EditorFieldProps {
  type: "list" | "tags";
  /** The suggested items, and what the list shows for each of them. */
  suggest: (text: string, items: readonly string[]) => ReadonlyMap<string, ReactNode>;
  /** The item as the note stores it, or a message if this text is not possible. */
  read: (text: string) => { item: string } | { error: string };
  /** Two items with the same key are the same item. */
  keyOf: (item: string) => string;
}

/** Chips with a text field for the next one. */
function ItemsField({ type, label, initial, suggest, read, keyOf, onKeyDown, onCommit }: ItemsFieldProps) {
  const [initialItems] = useState<readonly string[]>(() => (initial?.type === "list" || initial?.type === "tags" ? initial.items : []));
  const [items, setItems] = useState(initialItems);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const messageId = useId();

  /** `null` if the text is not possible. */
  const withText = (entered: string): readonly string[] | null => {
    if (entered.trim() === "") return items;
    const result = read(entered);
    if ("error" in result) {
      setError(result.error);
      return null;
    }
    return items.some((item) => keyOf(item) === keyOf(result.item)) ? items : [...items, result.item];
  };
  const add = (entered: string) => {
    const next = withText(entered);
    if (!next) return;
    setItems(next);
    setText("");
  };
  const save = (next: readonly string[], after: AfterEdit) =>
    onCommit(next === initialItems ? initial : next.length > 0 ? { type, items: next } : null, after);
  const commit = (after: AfterEdit) => {
    const next = withText(text);
    if (next) save(next, after);
  };
  const suggestions = suggest(text, items);
  return (
    <>
      <Autocomplete
        multiple
        freeSolo
        openOnFocus
        disableClearable
        options={[...suggestions.keys()]}
        filterOptions={(all) => all}
        getOptionLabel={listItemText}
        getOptionKey={(option) => option}
        value={[...items]}
        inputValue={text}
        onInputChange={(_event, next, reason) => {
          if (reason !== "input") return;
          setText(next);
          setError(null);
        }}
        onChange={(_event, next, reason, details) => {
          if ((reason === "createOption" || reason === "selectOption") && details) add(details.option);
          else setItems(next);
        }}
        // Enter adds the text or the active suggestion. If there is nothing to add, it saves.
        onKeyDown={(event) => onKeyDown(event, commit, text.trim() === "" && !hasChosenSuggestion(event))}
        slotProps={suggestionPopupProps}
        renderOption={({ key, ...optionProps }, option) => (
          <li key={key} {...optionProps}>
            {suggestions.get(option)}
          </li>
        )}
        renderValue={(selected, getItemProps) =>
          selected.map((item, index) => {
            const { key, ...itemProps } = getItemProps({ index });
            return <CompactBadge key={key} size="small" variant="outlined" label={listItemText(item)} {...itemProps} />;
          })
        }
        renderInput={({ slotProps }) => (
          <InputBase
            {...slotProps.input}
            autoFocus
            fullWidth
            // A text that is not possible must not prevent the save of the other items.
            onBlur={() => save(withText(text) ?? items, "stay")}
            inputProps={{
              ...slotProps.htmlInput,
              "aria-label": label,
              "aria-invalid": error !== null || undefined,
              "aria-describedby": error === null ? undefined : messageId,
            }}
          />
        )}
      />
      {error !== null && <FieldMessage id={messageId}>{error}</FieldMessage>}
    </>
  );
}

function ListField({ texts, ...props }: EditorFieldProps & { texts: readonly string[] }) {
  return (
    <ItemsField
      {...props}
      type="list"
      suggest={(inputValue, items) => {
        const unused = texts.filter((text) => !items.includes(text));
        return new Map(filterItems(unused, inputValue).map((item) => [item, listItemText(item)]));
      }}
      read={(text) => ({ item: text.trim() })}
      keyOf={(item) => item}
    />
  );
}

/** The same suggestions and rules as for **Add tag**. */
function TagsField({ tags, ...props }: EditorFieldProps & { tags: readonly TagCount[] }) {
  const { t } = useTranslation();
  return (
    <ItemsField
      {...props}
      type="tags"
      suggest={(text, items) =>
        new Map(createTagOptions(tags, text, items).map((option) => [option.tag, <TagOptionContent key={option.tag} option={option} />]))
      }
      read={(text) => {
        const tag = normalizeTag(text);
        const error = tagError(t, tag);
        return error === null ? { item: toKnownSpelling(tags, tag) } : { error };
      }}
      keyOf={tagKey}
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
  const isInvalid = () =>
    input.current?.validity.badInput === true || (type === "number" && text.trim() !== "" && !Number.isFinite(Number(text)));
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
      {refused && <FieldMessage id={messageId}>{invalidMessage}</FieldMessage>}
    </>
  );
}

export function BaseCellEditor({ column, type, value, suggestions, onCommit, onCancel }: BaseCellEditorProps) {
  const { t } = useTranslation();
  // Saving moves the focus back to the table. The blur event of the input must not save again.
  const finished = useRef(false);
  const finish = (action: () => void) => {
    if (finished.current) return;
    finished.current = true;
    action();
  };

  const field: EditorFieldProps = {
    label: t("bases.edit.label", { column }),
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
      return <ListField {...field} texts={suggestions.texts} />;
    case "tags":
      return <TagsField {...field} tags={suggestions.tags} />;
    case "text":
      return <TextField {...field} texts={suggestions.texts} />;
    case "link":
      return <LinkField {...field} links={suggestions.links} findFiles={suggestions.findFiles} />;
    default:
      return (
        <PlainField
          {...field}
          type={type}
          invalidMessage={t(type === "number" ? "bases.edit.invalidNumber" : "bases.edit.invalidDate", { column })}
          onCancel={() => finish(onCancel)}
        />
      );
  }
}
