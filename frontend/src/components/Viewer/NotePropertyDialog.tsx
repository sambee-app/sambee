import { Autocomplete, Button, FormControlLabel, MenuItem, Switch, TextField } from "@mui/material";
import type { TFunction } from "i18next";
import { type FormEvent, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { EMPTY_NOTE_INDEX, type NoteIndexState } from "../../bases/noteIndexState";
import {
  addAlias,
  addProperty,
  addTag,
  isValidPropertyName,
  type NewPropertyValue,
  type PropertyEdit,
  type TextChange,
} from "../../bases/notes/editProperties";
import { parseNote } from "../../bases/notes/noteParser";
import { ALIASES_PROPERTY, type InvalidProperties, isSamePropertyName, parseProperties, TAGS_PROPERTY } from "../../bases/notes/properties";
import { normalizeTag, validateTag } from "../../bases/notes/tags";
import { toKnownSpelling } from "../../bases/tagSuggestions";
import { TagField, TagIndexStatus } from "../../bases/ui/TagField";
import type { NoteCommandId } from "../../config/viewerCommands";
import { NOTE_COMMANDS } from "../../config/viewerCommands";
import { DialogNotice } from "../Dialog/DialogNotice";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { FormGroup, FormRow, FormSurface, formOutlinedControlSx } from "../Form/FormLayout";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const PROPERTY_TYPES = ["text", "number", "checkbox", "date", "datetime", "list"] as const;
type PropertyType = (typeof PROPERTY_TYPES)[number];
const INPUT_TYPES: Partial<Record<PropertyType, string>> = { date: "date", datetime: "datetime-local" };
/** Fields without a line between them, because they belong together. */
const singleColumnRowSx = { display: { md: "block" } };

export function describeInvalidProperties(t: TFunction, { reason, line }: InvalidProperties): string {
  switch (reason) {
    case "duplicate":
      return t("viewer.properties.invalidDuplicate", { line });
    case "not-properties":
      return t("viewer.properties.invalidStructure", { line });
    default:
      return t("viewer.properties.invalidSyntax", { line });
  }
}

interface FormProps {
  id: string;
  source: string;
  index: NoteIndexState;
  /** The dialog has its final position, so a list can open below a field. */
  settled: boolean;
  /**
   * Returns a message if the change is not possible. `createEdit` gets the text at this moment, because another program
   * can change the file while the dialog is open.
   */
  onSubmit: (createEdit: (currentSource: string) => PropertyEdit, messages: { exists: string }) => string | null;
}

function tagError(t: TFunction, tag: string): string | null {
  switch (validateTag(tag)) {
    case "empty":
      return t("viewer.properties.errors.tagEmpty");
    case "space":
      return t("viewer.properties.errors.tagSpace");
    case "characters":
      return t("viewer.properties.errors.tagCharacters");
    case "numeric":
      return t("viewer.properties.errors.tagNumeric");
    case "empty-part":
      return t("viewer.properties.errors.tagEmptyPart");
    case null:
      return null;
  }
}

function TagForm({ id, source, index, settled, onSubmit }: FormProps) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const noteTags = useMemo(() => parseNote(source).tags, [source]);
  const submit = (value: string) => {
    const tag = normalizeTag(value);
    const createEdit = (currentSource: string) => addTag(currentSource, toKnownSpelling(index.tags, tag));
    setError(tagError(t, tag) ?? onSubmit(createEdit, { exists: t("viewer.properties.errors.tagExists") }));
  };
  return (
    <form
      id={id}
      onSubmit={(event) => {
        event.preventDefault();
        submit(text);
      }}
    >
      {/* The list covers everything below the field. */}
      <TagIndexStatus index={index} />
      <TagField
        label={t("viewer.properties.tag")}
        value={text}
        onChange={(value) => {
          setText(value);
          setError(null);
        }}
        onSelect={submit}
        canOpen={settled}
        index={index}
        exclude={noteTags}
        error={error}
      />
    </form>
  );
}

function AliasForm({ id, onSubmit }: FormProps) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const alias = text.trim();
    setError(
      alias
        ? onSubmit((currentSource) => addAlias(currentSource, alias), { exists: t("viewer.properties.errors.aliasExists") })
        : t("viewer.properties.errors.aliasRequired")
    );
  };
  return (
    <form id={id} onSubmit={submit}>
      <TextField
        autoFocus
        fullWidth
        label={t("viewer.properties.alias")}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setError(null);
        }}
        error={Boolean(error)}
        helperText={error}
        sx={formOutlinedControlSx}
      />
    </form>
  );
}

function toPropertyValue(type: PropertyType, text: string, checked: boolean, items: readonly string[]): NewPropertyValue | undefined {
  switch (type) {
    case "checkbox":
      return checked;
    case "list":
      return items.length > 0 ? items : null;
    case "number":
      return text.trim() === "" ? null : Number.isFinite(Number(text)) ? Number(text) : undefined;
    default:
      return text.trim() || null;
  }
}

function PropertyForm({ id, onSubmit }: FormProps) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [selectedType, setSelectedType] = useState<PropertyType>("text");
  const [text, setText] = useState("");
  const [checked, setChecked] = useState(false);
  const [items, setItems] = useState<readonly string[]>([]);
  const [error, setError] = useState<{ field: "name" | "value"; message: string } | null>(null);
  const isTags = isSamePropertyName(name, TAGS_PROPERTY);
  // Obsidian expects a list for these names.
  const isAlwaysList = isTags || isSamePropertyName(name, ALIASES_PROPERTY);
  const type = isAlwaysList ? "list" : selectedType;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isValidPropertyName(name)) {
      const message = t(name.trim() ? "viewer.properties.errors.nameInvalid" : "viewer.properties.errors.nameRequired");
      setError({ field: "name", message });
      return;
    }
    const added = text.trim();
    const allItems = type === "list" && added ? [...new Set([...items, added])] : items;
    const values = isTags ? allItems.map(normalizeTag) : allItems;
    const invalidTag = isTags ? values.map((tag) => tagError(t, tag)).find((message) => message !== null) : null;
    const value = toPropertyValue(type, text, checked, values);
    if (invalidTag || value === undefined) {
      setError({ field: "value", message: invalidTag ?? t("viewer.properties.errors.numberInvalid") });
      return;
    }
    const message = onSubmit((currentSource) => addProperty(currentSource, name, value), {
      exists: t("viewer.properties.errors.nameExists", { name: name.trim() }),
    });
    setError(message ? { field: "name", message } : null);
  };

  const valueError = error?.field === "value" ? error.message : null;
  const changeText = (value: string) => {
    setText(value);
    setError(null);
  };
  return (
    <form id={id} onSubmit={submit}>
      <FormSurface>
        <FormGroup edge="both">
          <FormRow sx={singleColumnRowSx}>
            <TextField
              autoFocus
              fullWidth
              label={t("viewer.properties.name")}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError(null);
              }}
              error={error?.field === "name"}
              helperText={error?.field === "name" ? error.message : undefined}
              slotProps={{ htmlInput: { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } }}
              sx={formOutlinedControlSx}
            />
          </FormRow>
          <FormRow sx={singleColumnRowSx}>
            <TextField
              select
              fullWidth
              label={t("viewer.properties.type")}
              value={type}
              disabled={isAlwaysList}
              onChange={(event) => {
                setSelectedType(event.target.value as PropertyType);
                setText("");
                setError(null);
              }}
              sx={formOutlinedControlSx}
            >
              {PROPERTY_TYPES.map((option) => (
                <MenuItem key={option} value={option}>
                  {t(`viewer.properties.types.${option}`)}
                </MenuItem>
              ))}
            </TextField>
          </FormRow>
          <FormRow sx={singleColumnRowSx}>
            {type === "checkbox" ? (
              <FormControlLabel
                control={<Switch checked={checked} onChange={(event) => setChecked(event.target.checked)} />}
                label={t("viewer.properties.value")}
              />
            ) : type === "list" ? (
              <Autocomplete
                multiple
                freeSolo
                options={[]}
                value={[...items]}
                inputValue={text}
                onInputChange={(_event, value) => changeText(value)}
                onChange={(_event, next) => setItems([...new Set(next.map((item) => item.trim()).filter(Boolean))])}
                renderInput={(params) => (
                  <TextField
                    {...params}
                    label={t("viewer.properties.value")}
                    error={Boolean(valueError)}
                    helperText={valueError ?? t("viewer.properties.listHint")}
                    sx={formOutlinedControlSx}
                  />
                )}
              />
            ) : (
              <TextField
                key={type}
                fullWidth
                type={INPUT_TYPES[type] ?? "text"}
                label={t("viewer.properties.value")}
                value={text}
                onChange={(event) => changeText(event.target.value)}
                error={Boolean(valueError)}
                helperText={valueError}
                slotProps={{
                  inputLabel: INPUT_TYPES[type] ? { shrink: true } : undefined,
                  htmlInput: type === "number" ? { inputMode: "decimal" } : undefined,
                }}
                sx={formOutlinedControlSx}
              />
            )}
          </FormRow>
        </FormGroup>
      </FormSurface>
    </form>
  );
}

const FORMS = { "add-property": PropertyForm, "add-tag": TagForm, "add-alias": AliasForm } as const;

interface NotePropertyDialogProps {
  command: NoteCommandId | null;
  /** The text of the draft when the dialog opened. */
  source: string;
  /** The text of the draft at this moment. */
  getSource: () => string;
  index?: NoteIndexState;
  onApply: (change: TextChange) => void;
  onClose: () => void;
}

/** Adds a property, a tag, or an alias to the YAML block of the draft. It never changes other lines. */
export function NotePropertyDialog({ command, source, getSource, index = EMPTY_NOTE_INDEX, onApply, onClose }: NotePropertyDialogProps) {
  const { t } = useTranslation();
  const formId = useId();
  const [blocked, setBlocked] = useState<string | null>(null);
  const [settled, setSettled] = useState(false);
  // Keep the content during the closing transition.
  const [shown, setShown] = useState(command);
  if (command !== null && command !== shown) setShown(command);
  const properties = useMemo(() => (command ? parseProperties(source) : null), [command, source]);
  const invalid = properties?.status === "invalid" ? describeInvalidProperties(t, properties) : null;
  const Form = shown ? FORMS[shown] : null;

  const handleSubmit: FormProps["onSubmit"] = (createEdit, messages) => {
    const edit = createEdit(getSource());
    switch (edit.status) {
      case "changed":
        onApply(edit.change);
        onClose();
        return null;
      case "exists":
        return messages.exists;
      case "unsupported":
        setBlocked(t("viewer.properties.unsupported"));
        return null;
      case "invalid":
        setBlocked(describeInvalidProperties(t, edit));
        return null;
    }
  };

  return (
    <ResponsiveDialogShell
      open={command !== null}
      onClose={onClose}
      container={viewerFullscreenContainer}
      title={shown ? t(NOTE_COMMANDS[shown].titleKey) : ""}
      maxWidth="xs"
      disableRestoreFocus
      onTransitionEntered={() => setSettled(true)}
      onTransitionExited={() => {
        setShown(null);
        setBlocked(null);
        setSettled(false);
      }}
      actionNotice={<DialogNotice message={invalid ?? blocked} />}
      actions={
        <>
          <Button onClick={onClose} variant="outlined" sx={settingsUtilityButtonSx}>
            {t("common.actions.cancel")}
          </Button>
          <Button type="submit" form={formId} variant="contained" disabled={invalid !== null}>
            {t("viewer.properties.add")}
          </Button>
        </>
      }
    >
      {Form && !invalid ? <Form key={shown} id={formId} source={source} index={index} settled={settled} onSubmit={handleSubmit} /> : null}
    </ResponsiveDialogShell>
  );
}
