import AddIcon from "@mui/icons-material/Add";
import { Autocomplete, Box, TextField, Typography } from "@mui/material";
import { type KeyboardEvent, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formOutlinedControlSx } from "../../components/Form/FormLayout";
import { formatLocalizedNumber } from "../../utils/localeFormatting";
import type { NoteIndexState } from "../noteIndexState";
import { normalizeTag, validateTag } from "../notes/tags";
import { isKnownTag, suggestTags, type TagCount, type TagSuggestion, toKnownSpelling } from "../tagSuggestions";

type TagOption = TagSuggestion | { tag: string; create: true };

interface TagFieldProps {
  label: string;
  value: string;
  onChange: (text: string) => void;
  /** The user chose a tag from the list. */
  onSelect: (tag: string) => void;
  canOpen: boolean;
  index: NoteIndexState;
  /** Tags that the note already has. */
  exclude: readonly string[];
  error?: string | null;
}

/** The tags that fit the entered text. If the text is a new tag, the last option creates it. */
export function createTagOptions(tags: readonly TagCount[], text: string, exclude: readonly string[]): TagOption[] {
  const tag = normalizeTag(text);
  const options: TagOption[] = suggestTags(tags, tag, exclude);
  const isNew = validateTag(tag) === null && !isKnownTag(tags, tag) && !exclude.some((item) => item.toLowerCase() === tag.toLowerCase());
  return isNew ? [...options, { tag: toKnownSpelling(tags, tag), create: true }] : options;
}

/** Shows how often a tag is in use, and that a new tag is new. */
export function TagOptionContent({ option }: { option: TagOption }) {
  const { t } = useTranslation();
  if ("create" in option) {
    return (
      <Box sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0 }}>
        <AddIcon fontSize="small" sx={{ color: "text.secondary" }} />
        <Box component="span" sx={{ overflowWrap: "anywhere" }}>
          {t("viewer.tags.create", { tag: option.tag })}
        </Box>
      </Box>
    );
  }
  const { tag, count, match } = option;
  return (
    <>
      <Box component="span" sx={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
        {tag.slice(0, match.from)}
        <Box component="span" sx={{ fontWeight: 700 }}>
          {tag.slice(match.from, match.to)}
        </Box>
        {tag.slice(match.to)}
      </Box>
      <Typography component="span" variant="caption" sx={{ ml: 2, flexShrink: 0, color: "text.secondary" }}>
        {t("viewer.tags.noteCount", { count })}
      </Typography>
    </>
  );
}

/** One line about the source of the suggestions. The field also works without them. */
export function TagIndexStatus({ index }: { index: NoteIndexState }) {
  const { t } = useTranslation();
  let message: string | null = null;
  // While Sambee waits for its turn, it did not count the notes yet.
  if (index.phase === "listing" || index.phase === "waiting") message = t("viewer.tags.listing");
  else if (index.phase === "reading") {
    message = t("viewer.tags.reading", { read: formatLocalizedNumber(index.read), total: formatLocalizedNumber(index.total) });
  } else if (index.problem) message = t(`viewer.tags.problems.${index.problem}`);
  return (
    <Typography role="status" variant="caption" component="p" sx={{ mb: 1, minHeight: "1.66em", color: "text.secondary" }}>
      {message}
    </Typography>
  );
}

/** A text field that suggests the tags of the vault. A new tag is always a clear choice at the end of the list. */
export function TagField({ label, value, onChange, onSelect, canOpen, index, exclude, error }: TagFieldProps) {
  const [open, setOpen] = useState(true);
  const [highlighted, setHighlighted] = useState<TagOption | null>(null);
  const options = useMemo(() => createTagOptions(index.tags, value, exclude), [index.tags, value, exclude]);

  const handleKeyDown = (event: KeyboardEvent) => {
    // Tab takes the suggestion without adding it, so that the user can continue with a tag below it.
    const suggestion = highlighted ?? (value ? options[0] : undefined);
    if (event.key !== "Tab" || event.shiftKey || !open || !suggestion || suggestion.tag === value) return;
    event.preventDefault();
    setHighlighted(null);
    onChange(suggestion.tag);
  };

  return (
    <Autocomplete<TagOption>
      // The text can also be a new tag. The form around the field handles Enter if the list is closed.
      clearOnBlur={false}
      forcePopupIcon={false}
      autoHighlight={value !== ""}
      open={canOpen && open && options.length > 0}
      onOpen={() => setOpen(true)}
      onClose={() => setOpen(false)}
      options={options}
      filterOptions={(all) => all}
      getOptionLabel={(option) => option.tag}
      getOptionKey={(option) => `${"create" in option}:${option.tag}`}
      value={null}
      inputValue={value}
      onInputChange={(_event, text, reason) => {
        if (reason !== "input") return;
        setHighlighted(null);
        onChange(text);
        setOpen(true);
      }}
      onHighlightChange={(_event, option) => setHighlighted(option)}
      onChange={(_event, option) => option && onSelect(option.tag)}
      onKeyDown={handleKeyDown}
      slotProps={{ listbox: { sx: { maxHeight: "min(40dvh, 320px)" } } }}
      renderOption={({ key, ...optionProps }, option) => (
        <li key={key} {...optionProps}>
          <TagOptionContent option={option} />
        </li>
      )}
      renderInput={(params) => (
        <TextField
          {...params}
          autoFocus
          label={label}
          error={Boolean(error)}
          helperText={error}
          sx={formOutlinedControlSx}
          slotProps={{
            ...params.slotProps,
            htmlInput: { ...params.slotProps.htmlInput, autoCapitalize: "none", autoCorrect: "off", spellCheck: false },
          }}
        />
      )}
    />
  );
}
