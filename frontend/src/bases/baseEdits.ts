import type { LinkResolver } from "./linkResolver";
import { pathInScope } from "./noteFiles";
import { isSamePropertyName, type NoteProperty, TAGS_PROPERTY } from "./notes/properties";
import { readTagsProperty, splitTagsProperty } from "./notes/tags";
import { parseWholeWikiLink } from "./notes/wikiLinks";
import type { CellValue } from "./values";

/** A property of a note as YAML contains it. `undefined` means that the note does not have the property. */
export type RawValue = unknown;

interface UnsavedProperty {
  name: string;
  value: RawValue;
  /** Set after the save. `indexed` is the value that the index still has, because it did not read the note again yet. */
  saved: { indexed: RawValue } | null;
}

export const sameRawValue = (left: RawValue, right: RawValue): boolean => JSON.stringify(left) === JSON.stringify(right);

export const findEntry = (entries: readonly NoteProperty[], name: string): NoteProperty | undefined =>
  entries.find((entry) => isSamePropertyName(entry.name, name));

/** Cell values that the notes in memory do not contain yet. Queries use them, so that formulas change immediately. */
export class UnsavedProperties {
  private readonly byNote = new Map<string, UnsavedProperty[]>();

  has(path: string): boolean {
    return this.byNote.has(path);
  }

  find(path: string, name: string): UnsavedProperty | undefined {
    return this.byNote.get(path)?.find((property) => isSamePropertyName(property.name, name));
  }

  set(path: string, name: string, value: RawValue): void {
    this.delete(path, name);
    this.byNote.set(path, [...(this.byNote.get(path) ?? []), { name, value, saved: null }]);
  }

  delete(path: string, name: string): void {
    const rest = (this.byNote.get(path) ?? []).filter((property) => !isSamePropertyName(property.name, name));
    if (rest.length > 0) this.byNote.set(path, rest);
    else this.byNote.delete(path);
  }

  /** The user can change the cell again while its save runs. Then the newer value is still not saved. */
  markSaved(path: string, name: string, value: RawValue, indexed: RawValue): void {
    const property = this.find(path, name);
    if (property && sameRawValue(property.value, value)) property.saved = { indexed };
  }

  /** The index read the note again, so its record contains all saved values. */
  deleteSaved(path: string): void {
    for (const { name, saved } of this.byNote.get(path) ?? []) if (saved) this.delete(path, name);
  }

  /** If the index has a different value now, it read the note after the save. */
  deleteReplaced(readIndexed: (path: string, name: string) => RawValue): void {
    for (const [path, properties] of [...this.byNote]) {
      for (const { name, saved } of properties) {
        if (saved && !sameRawValue(readIndexed(path, name), saved.indexed)) this.delete(path, name);
      }
    }
  }

  /** The properties of a note with the unsaved values. */
  applyTo(path: string, entries: readonly NoteProperty[]): readonly NoteProperty[] {
    const unsaved = this.byNote.get(path);
    if (!unsaved) return entries;
    const result = [...entries];
    for (const { name, value } of unsaved) {
      const index = result.findIndex((entry) => isSamePropertyName(entry.name, name));
      const known = result[index];
      if (value === undefined) {
        if (known) result.splice(index, 1);
      } else if (known) result[index] = { name: known.name, value };
      else result.push({ name, value });
    }
    return result;
  }
}

interface LinkContext {
  resolver: LinkResolver;
  /** Path of the vault or folder in the connection. */
  scope: string;
}

/** The text in double brackets for a new link. A text with other brackets cannot be a link. */
function toLinkText({ text, target }: { text: string; target: string | null }, { resolver, scope }: LinkContext): string {
  if (target !== null) return `[[${resolver.linkText(pathInScope(target, scope))}]]`;
  const typed = text.trim();
  if (parseWholeWikiLink(typed)) return typed;
  return /[[\]]/.test(typed) ? typed : `[[${typed}]]`;
}

/** Items that the user did not change keep their type, for example a number. */
function toListItems(items: readonly string[], previous: RawValue): unknown[] {
  const known = Array.isArray(previous) ? previous.filter((item) => item !== null && typeof item !== "object") : [];
  return items.map((item) => known.find((original) => String(original) === item) ?? item);
}

/** The cell does not show invalid tags. The user did not delete them, so they stay at their positions. */
function toTagItems(items: readonly string[], previous: RawValue): unknown[] {
  const known: readonly unknown[] = typeof previous === "string" ? splitTagsProperty(previous) : [previous].flat();
  const result: unknown[] = [...items];
  for (const [index, part] of known.filter((item) => item !== null && item !== undefined).entries()) {
    if (readTagsProperty([part]).length === 0) result.splice(index, 0, part);
  }
  return result;
}

/** The value that the property `name` gets for an edited cell. */
export function toRawValue(name: string, value: CellValue, previous: RawValue, links: LinkContext): RawValue {
  if (value?.type === "tags" || (value === null && isSamePropertyName(name, TAGS_PROPERTY))) {
    const items = toTagItems(value?.items ?? [], previous);
    return items.length > 0 ? items : null;
  }
  if (value === null || value.type === "error") return null;
  switch (value.type) {
    case "list":
      return toListItems(value.items, previous);
    case "link":
      return toLinkText(value, links);
    case "datetime":
      // Obsidian always writes the seconds.
      return `${value.value}:00`;
    default:
      return value.value;
  }
}
